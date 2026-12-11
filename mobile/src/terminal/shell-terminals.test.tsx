// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostConnection } from "../transport/connection";
import { HostApi, type ShellTerminalTab } from "../data/host-api";
import {
  canResizeTerminalTab,
  SHELL_TERMINALS_FORBIDDEN_MESSAGE,
  SHELL_TERMINALS_UNAVAILABLE_MESSAGE,
  shellTabStatusLabel,
  useShellTerminals,
  type ShellTerminalsController,
} from "./shell-terminals";

vi.mock("expo-crypto", () => ({ randomUUID: () => "client-id" }));
vi.mock("expo-secure-store", () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

function makeApi(
  handler: (method: string, params?: Record<string, unknown>) => Promise<{ ok: true; value: unknown } | { ok: false; refusal: { code?: string; message: string } }>,
) {
  const request = vi.fn(handler);
  const api = new HostApi({
    request,
    onEvent: () => () => {},
  } as unknown as HostConnection);
  return { api, request };
}

describe("standalone shell terminals (PRO-633)", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("formats shell status labels and enforces resize permission rules for standalone vs shared agent PTYs", () => {
    expect(shellTabStatusLabel({ running: true, exitCode: null })).toBe("Running");
    expect(shellTabStatusLabel({ running: false, exitCode: 0 })).toBe("Exited (0)");
    expect(shellTabStatusLabel({ running: false, exitCode: 130 })).toBe("Exited (130)");
    expect(shellTabStatusLabel({ running: false, exitCode: null })).toBe("Exited");

    // Standalone shells need capability + Driver.
    expect(canResizeTerminalTab({ isStandaloneShell: true, supported: true, canDrive: true })).toBe(true);
    expect(canResizeTerminalTab({ isStandaloneShell: true, supported: true, canDrive: false })).toBe(false);
    expect(canResizeTerminalTab({ isStandaloneShell: true, supported: false, canDrive: true })).toBe(false);

    // Shared agent PTYs additionally require steerLease or explicit allowSharedResize.
    expect(canResizeTerminalTab({ isStandaloneShell: false, supported: true, canDrive: true })).toBe(false);
    expect(canResizeTerminalTab({ isStandaloneShell: false, supported: true, canDrive: true, hasSteerLease: true })).toBe(true);
    expect(canResizeTerminalTab({ isStandaloneShell: false, supported: true, canDrive: true, allowSharedResize: true })).toBe(true);
  });

  it("lists shell tabs for Viewers while blocking spawn/resize/rename/kill locally", async () => {
    const existing: ShellTerminalTab = {
      tabId: "sh-1",
      title: "zsh",
      shell: "zsh",
      cols: 80,
      rows: 24,
      running: true,
      exitCode: null,
    };
    const { api, request } = makeApi(async (method) => {
      if (method === "sync.capabilities") return { ok: true, value: { shellTerminals: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "viewer" } };
      if (method === "pty.list") return { ok: true, value: { sessionId: "s1", tabs: [existing] } };
      return { ok: false, refusal: { message: `unexpected ${method}` } };
    });

    let latest!: ShellTerminalsController;
    function Harness() {
      latest = useShellTerminals(api, "s1");
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(latest.supported).toBe(true);
    expect(latest.canDrive).toBe(false);
    expect(latest.canManage).toBe(false);
    expect(latest.tabs).toEqual([existing]);

    await act(async () => {
      expect(await latest.spawn({ title: "tests" })).toEqual({ done: false, message: SHELL_TERMINALS_FORBIDDEN_MESSAGE, code: "forbidden" });
      expect(await latest.resize("sh-1", 60, 20)).toEqual({ done: false, message: SHELL_TERMINALS_FORBIDDEN_MESSAGE, code: "forbidden" });
      expect(await latest.rename("sh-1", "server")).toEqual({ done: false, message: SHELL_TERMINALS_FORBIDDEN_MESSAGE, code: "forbidden" });
      expect(await latest.kill("sh-1")).toEqual({ done: false, message: SHELL_TERMINALS_FORBIDDEN_MESSAGE, code: "forbidden" });
    });
    expect(request).not.toHaveBeenCalledWith("pty.spawn", expect.anything());
  });

  it("spawns, resizes (clamped to 20..300 x 5..120), renames, and kills shell tabs for Drivers", async () => {
    const spawned: ShellTerminalTab = {
      tabId: "sh-2",
      title: "vitest",
      shell: "zsh",
      cols: 48,
      rows: 30,
      running: true,
      exitCode: null,
    };
    const { api, request } = makeApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { shellTerminals: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      if (method === "pty.list") return { ok: true, value: { sessionId: "s1", tabs: [] } };
      if (method === "pty.spawn") return { ok: true, value: { sessionId: "s1", tab: spawned } };
      if (method === "pty.resize") return { ok: true, value: { sessionId: "s1", tabId: params?.tabId, cols: params?.cols, rows: params?.rows } };
      if (method === "pty.rename") return { ok: true, value: { sessionId: "s1", tabId: params?.tabId, title: params?.title } };
      if (method === "pty.kill") return { ok: true, value: { sessionId: "s1", tabId: params?.tabId, killed: true } };
      return { ok: false, refusal: { message: `unexpected ${method}` } };
    });

    let latest!: ShellTerminalsController;
    function Harness() {
      latest = useShellTerminals(api, "s1");
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    expect(latest.canManage).toBe(true);
    expect(latest.tabs).toEqual([]);

    await act(async () => {
      expect(await latest.spawn({ title: "vitest", cols: 48, rows: 30 })).toEqual({ done: true, sessionId: "s1", tab: spawned });
    });
    expect(latest.tabs).toEqual([spawned]);

    // Out-of-bounds dimensions are clamped before hitting pty.resize.
    await act(async () => {
      expect(await latest.resize("sh-2", 500, 2, { allowSharedResize: true })).toEqual({
        done: true,
        sessionId: "s1",
        tabId: "sh-2",
        cols: 300,
        rows: 5,
      });
    });
    expect(request).toHaveBeenCalledWith("pty.resize", {
      sessionId: "s1",
      tabId: "sh-2",
      cols: 300,
      rows: 5,
      allowSharedResize: true,
    });
    expect(latest.tabs[0]).toMatchObject({ cols: 300, rows: 5 });

    await act(async () => {
      expect(await latest.rename("sh-2", "  dev server  ")).toEqual({
        done: true,
        sessionId: "s1",
        tabId: "sh-2",
        title: "dev server",
      });
    });
    expect(latest.tabs[0].title).toBe("dev server");

    await act(async () => {
      expect(await latest.kill("sh-2")).toEqual({ done: true });
    });
    expect(latest.tabs).toEqual([]);
  });

  it("degrades cleanly when an older host does not advertise shellTerminals", async () => {
    const { api, request } = makeApi(async (method) => {
      if (method === "sync.capabilities") return { ok: true, value: { terminal: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      return { ok: false, refusal: { message: `unexpected ${method}` } };
    });

    let latest!: ShellTerminalsController;
    function Harness() {
      latest = useShellTerminals(api, "s1");
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    expect(latest.supported).toBe(false);
    expect(request).not.toHaveBeenCalledWith("pty.list", expect.anything());

    await act(async () => {
      expect(await latest.spawn()).toEqual({
        done: false,
        message: SHELL_TERMINALS_UNAVAILABLE_MESSAGE,
        code: "unavailable",
      });
    });
  });
});
