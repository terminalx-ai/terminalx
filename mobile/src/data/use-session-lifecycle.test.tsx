// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostConnection } from "../transport/connection";
import { HostApi } from "./host-api";
import {
  deleteSafetySummary,
  LIFECYCLE_FORBIDDEN_MESSAGE,
  LIFECYCLE_UNAVAILABLE_MESSAGE,
  requiresDirtyDeleteConfirmation,
  useSessionLifecycle,
  type SessionLifecycleController,
} from "./use-session-lifecycle";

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
  const listeners = new Set<(event: { method: string; params?: unknown }) => void>();
  const request = vi.fn(handler);
  const api = new HostApi({
    request,
    onEvent: (listener: (event: { method: string; params?: unknown }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as HostConnection);
  const emit = (method: string) => {
    for (const listener of listeners) listener({ method });
  };
  return { api, request, emit };
}

describe("useSessionLifecycle (PRO-629)", () => {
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

  it("evaluates delete preflight safety warnings and confirmDirty requirements", () => {
    const dirty = { sessionId: "s1", unpushedCommits: 2, openPrUrl: "https://github.com/org/repo/pull/99", dirtyFiles: 3, isWorktree: true };
    expect(requiresDirtyDeleteConfirmation(dirty)).toBe(true);
    expect(deleteSafetySummary(dirty)).toEqual({
      requiresConfirmDirty: true,
      hasOpenPr: true,
      warnings: [
        "3 uncommitted files in worktree",
        "2 unpushed commits",
        "Linked pull request is still open",
      ],
    });

    const cleanCheckout = { sessionId: "s2", unpushedCommits: 5, openPrUrl: null, dirtyFiles: 4, isWorktree: false };
    expect(requiresDirtyDeleteConfirmation(cleanCheckout)).toBe(false);
    expect(deleteSafetySummary(cleanCheckout)).toEqual({
      requiresConfirmDirty: false,
      hasOpenPr: false,
      warnings: [],
    });
  });

  it("gates all mutations on both sessionLifecycle capability and Driver scope", async () => {
    const { api, request } = makeApi(async (method) => {
      if (method === "sync.capabilities") return { ok: true, value: { sessionLifecycle: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "viewer" } };
      return { ok: true, value: {} };
    });

    let latest!: SessionLifecycleController;
    function Harness() {
      latest = useSessionLifecycle(api);
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(latest.supported).toBe(true);
    expect(latest.canDrive).toBe(false);
    expect(latest.canMutate).toBe(false);

    // Viewer cannot send mutating RPCs; fails fast with forbidden without touching the host.
    let res!: Awaited<ReturnType<SessionLifecycleController["rename"]>>;
    await act(async () => {
      res = await latest.rename("s1", "New title");
    });
    expect(res).toEqual({ done: false, message: LIFECYCLE_FORBIDDEN_MESSAGE, code: "forbidden" });
    expect(request).not.toHaveBeenCalledWith("sessions.rename", expect.anything());
  });

  it("degrades cleanly when an older host omits sessionLifecycle", async () => {
    const { api, request } = makeApi(async (method) => {
      if (method === "sync.capabilities") return { ok: true, value: { sessionControls: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      return { ok: true, value: {} };
    });

    let latest!: SessionLifecycleController;
    function Harness() {
      latest = useSessionLifecycle(api);
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });

    expect(latest.supported).toBe(false);
    expect(latest.canDrive).toBe(true);
    expect(latest.canMutate).toBe(false);

    let preflight!: Awaited<ReturnType<SessionLifecycleController["deletePreflight"]>>;
    await act(async () => {
      preflight = await latest.deletePreflight("s1");
    });
    expect(preflight).toEqual({ ok: false, message: LIFECYCLE_UNAVAILABLE_MESSAGE, code: "unavailable" });
    expect(request).not.toHaveBeenCalledWith("sessions.deletePreflight", expect.anything());
  });

  it("rejects stale callbacks and waits for the new host's authority after switching APIs", async () => {
    const old = makeApi(async (method) => method === "sync.capabilities"
      ? { ok: true, value: { sessionLifecycle: 1 } }
      : { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } });
    let finish!: (result: { ok: true; value: unknown }) => void;
    const next = makeApi(async (method) => method === "sync.capabilities"
      ? new Promise((resolve) => { finish = resolve; })
      : { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "viewer" } });
    let api = old.api;
    let latest!: SessionLifecycleController;
    function Harness() { latest = useSessionLifecycle(api); return null; }
    await act(async () => { root.render(<Harness />); });
    expect(latest.canMutate).toBe(true);
    const stale = latest;
    api = next.api;
    await act(async () => { root.render(<Harness />); });
    expect(latest.canMutate).toBe(false);
    await act(async () => {
      expect((await stale.setArchived("s1", true)).done).toBe(false);
      expect((await latest.deleteSession("s1")).done).toBe(false);
      finish({ ok: true, value: { sessionLifecycle: 1 } });
    });
    expect(latest.canDrive).toBe(false);
    expect(latest.canMutate).toBe(false);
    expect(old.request).not.toHaveBeenCalledWith("sessions.setArchived", expect.anything());
    expect(next.request).not.toHaveBeenCalledWith("sessions.delete", expect.anything());
  });

  it("executes all 8 lifecycle RPCs for a Driver on a capable host and invokes onChanged", async () => {
    const tab = {
      id: "t-2",
      title: "Codex review",
      harness: "codex",
      model: "gpt-5.6",
      effort: "high",
      permissionMode: "default",
      status: "idle",
      modified: "2026-12-11T10:00:00Z",
    };
    const { api, request } = makeApi(async (method, params) => {
      if (method === "sync.capabilities") return { ok: true, value: { sessionLifecycle: 1 } };
      if (method === "status.get") return { ok: true, value: { protocolVersion: 1, product: "terminalx", deviceScope: "driver" } };
      if (method === "sessions.rename") return { ok: true, value: { sessionId: params?.sessionId, title: params?.title } };
      if (method === "sessions.setStatus") return { ok: true, value: { sessionId: params?.sessionId, manualStatus: params?.manualStatus } };
      if (method === "sessions.setArchived") return { ok: true, value: { sessionId: params?.sessionId, archived: params?.archived } };
      if (method === "sessions.deletePreflight") {
        return { ok: true, value: { sessionId: params?.sessionId, unpushedCommits: 1, openPrUrl: null, dirtyFiles: 0, isWorktree: true } };
      }
      if (method === "sessions.delete") return { ok: true, value: { sessionId: params?.sessionId, deleted: true } };
      if (method === "session.renameTab") return { ok: true, value: { sessionId: params?.sessionId, tabId: params?.tabId, title: params?.title } };
      if (method === "session.reopenTab") return { ok: true, value: { sessionId: params?.sessionId, tab } };
      if (method === "session.addTab") return { ok: true, value: { sessionId: params?.sessionId, tab } };
      return { ok: false, refusal: { code: "unknown", message: `unexpected ${method}` } };
    });

    const onChanged = vi.fn();
    let latest!: SessionLifecycleController;
    function Harness() {
      latest = useSessionLifecycle(api, { onChanged });
      return null;
    }

    await act(async () => {
      root.render(<Harness />);
    });
    expect(latest.canMutate).toBe(true);

    await act(async () => {
      expect(await latest.rename("s1", "  Fix auth  ")).toEqual({ done: true, sessionId: "s1", title: "Fix auth" });
      expect(await latest.setStatus("s1", "in_review")).toEqual({ done: true, sessionId: "s1", manualStatus: "in_review" });
      expect(await latest.setArchived("s1", true)).toEqual({ done: true, sessionId: "s1", archived: true });
      expect(await latest.deletePreflight("s1")).toEqual({
        ok: true,
        preflight: { sessionId: "s1", unpushedCommits: 1, openPrUrl: null, dirtyFiles: 0, isWorktree: true },
      });
      expect(await latest.deleteSession("s1", { confirmDirty: true })).toEqual({ done: true, sessionId: "s1", deleted: true });
      expect(await latest.renameTab("s1", "t1", "   ")).toEqual({ done: true, sessionId: "s1", tabId: "t1", title: null });
      expect(await latest.reopenTab("s1")).toEqual({ done: true, sessionId: "s1", tab });
      expect(await latest.addTab("s1", { harness: "codex", model: "gpt-5.6", effort: "high" })).toEqual({ done: true, sessionId: "s1", tab });
    });

    expect(onChanged).toHaveBeenCalledTimes(7); // 7 mutations (deletePreflight is read-only)
    expect(request).toHaveBeenCalledWith("sessions.delete", { sessionId: "s1", confirmDirty: true });
    expect(request).toHaveBeenCalledWith("session.renameTab", { sessionId: "s1", tabId: "t1", title: null });
    expect(request).toHaveBeenCalledWith("session.reopenTab", { sessionId: "s1" });
    expect(request).toHaveBeenCalledWith("session.addTab", { sessionId: "s1", harness: "codex", model: "gpt-5.6", effort: "high" });
  });
});
