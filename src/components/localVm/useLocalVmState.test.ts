import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalVmState } from "@/types/localVm";
import { environment, task } from "./localVm.testSupport";

const mocks = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/lib/localVm", () => ({ localVmRequest: mocks.request }));
vi.mock("@/lib/api", () => ({ errorMessage: (error: unknown) => String(error) }));

beforeEach(() => { vi.resetModules(); mocks.request.mockReset(); });
afterEach(() => { vi.useRealTimers(); cleanup(); });

describe("local VM journal refresh", () => {
  it("does not erase an acknowledged task when an older in-flight poll returns", async () => {
    const state: LocalVmState = { enabled: true, environments: { env: environment }, tasks: {} };
    mocks.request.mockResolvedValueOnce(state);
    const store = await import("./useLocalVmState");
    const view = renderHook(() => store.useLocalVmState());
    await waitFor(() => expect(view.result.current.state).toEqual(state));
    let finishPoll!: (state: LocalVmState) => void;
    mocks.request.mockImplementationOnce(() => new Promise<LocalVmState>((resolve) => { finishPoll = resolve; }));
    let poll!: Promise<void>;
    act(() => { poll = store.refreshLocalVmState(); });
    const acknowledged = task();
    act(() => store.acknowledgeLocalVmTask(acknowledged));
    expect(view.result.current.state?.tasks.task).toEqual(acknowledged);
    await act(async () => { finishPoll(state); await poll; });
    expect(view.result.current.state?.tasks.task).toEqual(acknowledged);
  });

  it("reports a lost state reply while retaining the last known task history", async () => {
    const state: LocalVmState = { enabled: true, environments: { env: environment }, tasks: { task: task() } };
    mocks.request.mockResolvedValueOnce(state);
    const store = await import("./useLocalVmState");
    const view = renderHook(() => store.useLocalVmState());
    await waitFor(() => expect(view.result.current.state).toEqual(state));
    mocks.request.mockRejectedValueOnce(new Error("host journal unavailable"));
    await act(async () => { await store.refreshLocalVmState(); });
    expect(view.result.current.error).toContain("host journal unavailable");
    expect(view.result.current.state?.tasks.task).toEqual(state.tasks.task);
  });

  it("pauses polling when disabled and emits 0 idle React re-renders over 60s", async () => {
    vi.useFakeTimers();
    const disabledState: LocalVmState = { enabled: false, environments: {}, tasks: {} };
    mocks.request.mockImplementation(async () => structuredClone(disabledState));
    const store = await import("./useLocalVmState");
    let renders = 0;
    const view = renderHook(() => {
      renders++;
      return store.useLocalVmState();
    });
    await act(async () => { await Promise.resolve(); });
    expect(view.result.current.state).toEqual(disabledState);
    expect(mocks.request).toHaveBeenCalledTimes(1);

    const rendersAfterLoad = renders;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(renders).toBe(rendersAfterLoad);

    // Still refreshes on app resume (focus) without re-rendering when unchanged.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(mocks.request).toHaveBeenCalledTimes(2);
    expect(renders).toBe(rendersAfterLoad);
  });

  it("backs off to 30s when enabled but idle and causes 0 idle React re-renders over 60s", async () => {
    vi.useFakeTimers();
    const idleState: LocalVmState = {
      enabled: true,
      environments: { env: environment },
      tasks: { task: task({ status: "completed" }) },
    };
    mocks.request.mockImplementation(async () => structuredClone(idleState));
    const store = await import("./useLocalVmState");
    let renders = 0;
    const refreshingValues: boolean[] = [];
    const view = renderHook(() => {
      renders++;
      const snap = store.useLocalVmState();
      refreshingValues.push(snap.refreshing);
      return snap;
    });
    await act(async () => { await Promise.resolve(); });
    expect(view.result.current.state).toEqual(idleState);
    expect(mocks.request).toHaveBeenCalledTimes(1);
    expect(refreshingValues.every((v) => v === false)).toBe(true);

    const rendersAfterLoad = renders;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    // 2 backed-off 30s polls instead of 20 (3s), and 0 idle React re-renders instead of 40.
    expect(mocks.request).toHaveBeenCalledTimes(3);
    expect(renders).toBe(rendersAfterLoad);
    expect(refreshingValues.every((v) => v === false)).toBe(true);
  });

  it("polls every 3s while a task is active and immediately speeds up on acknowledgeLocalVmTask", async () => {
    vi.useFakeTimers();
    const idleState: LocalVmState = { enabled: true, environments: { env: environment }, tasks: {} };
    const runningTask = task({ status: "running" });
    let currentState: LocalVmState = idleState;
    mocks.request.mockImplementation(async () => structuredClone(currentState));
    const store = await import("./useLocalVmState");
    const view = renderHook(() => store.useLocalVmState());
    await act(async () => { await Promise.resolve(); });
    expect(mocks.request).toHaveBeenCalledTimes(1);

    // Acknowledge an active task -> switches immediately from 30s idle backoff to 3s active polling.
    currentState = { ...idleState, tasks: { task: runningTask } };
    act(() => store.acknowledgeLocalVmTask(runningTask));
    expect(view.result.current.state?.tasks.task.status).toBe("running");

    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(mocks.request).toHaveBeenCalledTimes(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
    expect(mocks.request).toHaveBeenCalledTimes(3);
  });
});
