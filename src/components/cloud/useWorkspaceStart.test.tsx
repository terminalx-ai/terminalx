import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudWorkspaceListItem } from "@/lib/api";

const mocks = vi.hoisted(() => ({ resume: vi.fn(), refresh: vi.fn(async () => undefined), reconnect: vi.fn() }));
vi.mock("@/lib/cloudCatalog", async (original) => ({ ...(await original<typeof import("@/lib/cloudCatalog")>()), resumeCloudWorkspace: mocks.resume, refreshCloudCatalog: mocks.refresh }));
vi.mock("@/lib/cloudConnections", async (original) => ({ ...(await original<typeof import("@/lib/cloudConnections")>()), reconnectCloudWorkspace: mocks.reconnect }));

import { useWorkspaceStart } from "./useWorkspaceStart";

const TARGET = { orgId: "org-a", workspaceId: "w1" };
const item = (operation: Record<string, unknown> | null = null) => ({
  workspace: { id: "w1", orgId: "org-a", name: "api-fix", provider: "box", state: "suspended", accessMode: "private", createdAt: 1, updatedAt: 1, releaseDisposition: null },
  latestOperation: operation && { id: "op", workspaceId: "w1", type: "create", action: "resume", state: "running", stage: "connecting-relay", createdAt: Date.now(), ...operation },
}) as CloudWorkspaceListItem;
type Props = { asleep?: boolean; comingUp?: boolean; connected?: boolean; row?: CloudWorkspaceListItem | null; mayStart?: boolean };
const mount = (props: Props) => renderHook(({ asleep = false, comingUp = false, connected = false, row = item(), mayStart = true }: Props) =>
  useWorkspaceStart({ ...TARGET, asleep, comingUp, connected }, row, mayStart), { initialProps: props });
const press = async (hook: ReturnType<typeof mount>) => { await act(async () => hook.result.current.action!.run()); };
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => { vi.useFakeTimers(); mocks.resume.mockReset().mockResolvedValue(undefined); mocks.refresh.mockClear(); mocks.reconnect.mockClear(); });
afterEach(() => { vi.useRealTimers(); });

describe("the way on from a page whose workspace is not there", () => {
  it("starts a stopped one, and says why when the start is refused", async () => {
    mocks.resume.mockRejectedValue({ code: "cloud_workspace_concurrency_exceeded" });
    const hook = mount({ asleep: true });
    expect(hook.result.current.action?.label).toBe("Start workspace");
    await press(hook);
    expect(hook.result.current.note).toContain("Stop one to start another.");
    // Not left dead: it can be pressed again, and the old reason goes.
    expect(hook.result.current.busy).toBe(false);
    mocks.resume.mockResolvedValue(undefined);
    await press(hook);
    expect(hook.result.current.note).toBeNull();
    expect(mocks.resume).toHaveBeenCalledTimes(2);
  });

  it("says why the last start failed, and offers it again", () => {
    const hook = mount({ asleep: true, row: item({ state: "failed", errorCode: "cloud_provider_unavailable" }) });
    expect(hook.result.current.note).toContain("The provider did not answer.");
    expect(hook.result.current.action?.label).toBe("Try again");
  });

  it("offers nothing while a start goes as usual, and another try once it is slow", async () => {
    const hook = mount({ asleep: true, comingUp: true, row: item({}) });
    expect(hook.result.current.action).toBeNull();
    await pass(59_000);
    expect(hook.result.current.action).toBeNull();
    await pass(1_000);
    expect(hook.result.current.action?.label).toBe("Try again");
  });

  it("offers it at once for a start that was slow before this page opened", () => {
    expect(mount({ asleep: true, comingUp: true, row: item({ createdAt: Date.now() - 252_000 }) }).result.current.action?.label).toBe("Try again");
  });

  it("offers it for a wake the server never took up, counted from when this page saw it", async () => {
    const hook = mount({ asleep: true, comingUp: true });
    expect(hook.result.current.startedAt).toBe(Date.now());
    await pass(60_000);
    expect(hook.result.current.action?.label).toBe("Try again");
  });

  it("asks once per press, then connects afresh; a start the server is already on is no error", async () => {
    let refuse = (_: unknown) => undefined as void;
    mocks.resume.mockImplementation(() => new Promise((_, reject) => { refuse = reject; }));
    const hook = mount({ asleep: true, comingUp: true, row: item({ createdAt: Date.now() - 252_000 }) });
    const { run } = hook.result.current.action!;
    act(() => { run(); run(); });
    expect(hook.result.current.busy).toBe(true);
    expect(mocks.resume).toHaveBeenCalledTimes(1);
    await act(async () => refuse({ code: "cloud_workspace_operation_in_progress" }));
    expect(hook.result.current.busy).toBe(false);
    expect(hook.result.current.note).toBeNull();
    expect(hook.result.current.answer).toBe("The cloud is still working on this start.");
    expect(mocks.reconnect).toHaveBeenCalledWith(TARGET);
    expect(mocks.refresh).toHaveBeenCalledWith("org-a");
  });

  it("connects afresh, and never starts anything, for a running workspace that does not connect", async () => {
    const hook = mount({});
    expect(hook.result.current.action).toBeNull();
    await pass(20_000);
    expect(hook.result.current.action?.label).toBe("Try again");
    await press(hook);
    expect(mocks.reconnect).toHaveBeenCalledWith(TARGET);
    expect(mocks.resume).not.toHaveBeenCalled();
  });

  it("lets someone who may not start it only connect afresh", async () => {
    expect(mount({ asleep: true, mayStart: false }).result.current.action).toBeNull();
    const hook = mount({ asleep: true, comingUp: true, mayStart: false, row: item({ createdAt: Date.now() - 252_000 }) });
    await press(hook);
    expect(mocks.resume).not.toHaveBeenCalled();
    expect(mocks.reconnect).toHaveBeenCalledTimes(1);
    expect(hook.result.current.answer).toBe("Connecting again.");
    hook.rerender({ asleep: true, mayStart: false });
    expect(hook.result.current.answer).toBeNull();
  });

  it("offers nothing once connected, and counts the next wait from its own start", async () => {
    const hook = mount({});
    await pass(20_000);
    hook.rerender({ connected: true });
    expect(hook.result.current.action).toBeNull();
    hook.rerender({ connected: false });
    expect(hook.result.current.action).toBeNull();
  });
});
