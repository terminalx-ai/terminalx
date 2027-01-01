import { StrictMode } from "react";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTabRead } from "./useTabRead";
import type { TabEntry } from "@/types/session";

afterEach(() => {
  vi.useRealTimers();
});

describe("tab read state", () => {
  it("keeps an open tab's reminder until revisiting it, including while waiting or working", () => {
    const read = vi.fn(async () => {});
    const tab: Pick<TabEntry, "id" | "status" | "markedUnread"> = { id: "one", status: "waiting" };
    const { rerender } = renderHook(({ active, markedUnread }) => useTabRead(active, "local", { ...tab, markedUnread }, read), { initialProps: { active: true, markedUnread: false } });
    rerender({ active: true, markedUnread: true });
    expect(read).not.toHaveBeenCalled();
    rerender({ active: false, markedUnread: true });
    expect(read).not.toHaveBeenCalled();
    rerender({ active: true, markedUnread: true });
    expect(read).toHaveBeenCalledExactlyOnceWith("one");
  });
  it("clears a persisted reminder on first open and reads a newly completed turn", () => {
    const read = vi.fn(async () => {});
    const first: Pick<TabEntry, "id" | "status" | "markedUnread"> = { id: "one", status: "idle", markedUnread: true };
    const { rerender } = renderHook(({ tab }: { tab: Pick<TabEntry, "id" | "status" | "markedUnread"> }) => useTabRead(true, "local", tab, read), { initialProps: { tab: first } });
    expect(read).toHaveBeenCalledExactlyOnceWith("one");
    rerender({ tab: { ...first, markedUnread: false, status: "in_progress" } });
    expect(read).toHaveBeenCalledTimes(1);
    rerender({ tab: { ...first, markedUnread: false, status: "completed" } });
    expect(read).toHaveBeenCalledTimes(2);
    rerender({ tab: { id: "two", status: "idle", markedUnread: true } });
    expect(read).toHaveBeenLastCalledWith("two");
  });
  it("keeps a reminder set during the current visit even when the turn finishes", () => {
    const read = vi.fn(async () => {});
    const first: Pick<TabEntry, "id" | "status" | "markedUnread"> = { id: "one", status: "in_progress", markedUnread: false };
    const { rerender } = renderHook(({ tab }) => useTabRead(true, "local", tab, read), { initialProps: { tab: first } });
    rerender({ tab: { ...first, markedUnread: true } });
    rerender({ tab: { ...first, markedUnread: true, status: "completed" } });
    expect(read).not.toHaveBeenCalled();
  });
  it("reads a failed turn as it reads an answer, though its warning keeps the tab waiting", () => {
    const read = vi.fn(async () => {});
    type Read = Pick<TabEntry, "id" | "status" | "markedUnread" | "turnFailed">;
    const { rerender } = renderHook(({ active, tab }: { active: boolean; tab: Read }) => useTabRead(active, "local", tab, read), { initialProps: { active: true, tab: { id: "one", status: "in_progress" } as Read } });
    rerender({ active: true, tab: { id: "one", status: "waiting" } });
    expect(read).not.toHaveBeenCalled();
    rerender({ active: true, tab: { id: "one", status: "waiting", turnFailed: true } });
    expect(read).toHaveBeenCalledTimes(1);
    rerender({ active: false, tab: { id: "one", status: "waiting", turnFailed: true } });
    rerender({ active: true, tab: { id: "one", status: "waiting", turnFailed: true } });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("retries with bounded backoff when markRead rejects while staying on the tab", async () => {
    vi.useFakeTimers();
    const read = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("runtime restarting"))
      .mockRejectedValueOnce(new Error("still restarting"))
      .mockResolvedValueOnce(undefined);
    renderHook(() => useTabRead(true, "local", { id: "one", status: "completed", markedUnread: false }, read));

    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    expect(read).toHaveBeenCalledTimes(3);

    // Once succeeded, no more retries fire.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("retries for a failed turn too, until somebody asks something else of the reader", async () => {
    vi.useFakeTimers();
    const read = vi.fn<() => Promise<void>>().mockRejectedValue(new Error("offline"));
    type Read = Pick<TabEntry, "id" | "status" | "markedUnread" | "turnFailed">;
    const failed: Read = { id: "one", status: "waiting", turnFailed: true };
    const { rerender } = renderHook(({ tab }: { tab: Read }) => useTabRead(true, "local", tab, read), { initialProps: { tab: failed } });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(read).toHaveBeenCalledTimes(2);
    rerender({ tab: { id: "one", status: "waiting" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("stops timer retries after bounded attempts and retries when the window regains focus", async () => {
    vi.useFakeTimers();
    const read = vi.fn<() => Promise<void>>().mockRejectedValue(new Error("offline"));
    renderHook(() => useTabRead(true, "local", { id: "one", status: "idle", markedUnread: true }, read));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    // Initial attempt + 4 bounded retries = 5, never an infinite loop.
    expect(read).toHaveBeenCalledTimes(5);

    read.mockResolvedValueOnce(undefined);
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(read).toHaveBeenCalledTimes(6);

    // Further focus events do nothing once cleared.
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(read).toHaveBeenCalledTimes(6);
  });

  it("cancels pending retries on unmount, deactivation, tab switch, or manual unread", async () => {
    vi.useFakeTimers();
    const read = vi.fn<() => Promise<void>>().mockRejectedValue(new Error("offline"));
    const { rerender, unmount } = renderHook(
      ({ active, tab }: { active: boolean; tab: Pick<TabEntry, "id" | "status" | "markedUnread"> }) =>
        useTabRead(active, "local", tab, read),
      { initialProps: { active: true, tab: { id: "one", status: "completed" as const, markedUnread: false } } },
    );

    expect(read).toHaveBeenCalledTimes(1);
    // Leaving the tab cancels pending retries.
    rerender({ active: false, tab: { id: "one", status: "completed", markedUnread: false } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(read).toHaveBeenCalledTimes(1);

    // Re-entering tries again; manually marking unread cancels the retry.
    rerender({ active: true, tab: { id: "one", status: "completed", markedUnread: false } });
    expect(read).toHaveBeenCalledTimes(2);
    rerender({ active: true, tab: { id: "one", status: "completed", markedUnread: true } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(read).toHaveBeenCalledTimes(2);

    // Switching tabs and unmounting leaves no leaked timers.
    rerender({ active: true, tab: { id: "two", status: "completed", markedUnread: false } });
    expect(read).toHaveBeenCalledTimes(3);
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("re-arms backoff and focus retries cleanly under React StrictMode double-effect on mount", async () => {
    vi.useFakeTimers();
    const read = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("pass-1"))
      .mockRejectedValueOnce(new Error("pass-2"))
      .mockResolvedValueOnce(undefined);

    renderHook(
      () => useTabRead(true, "local", { id: "one", status: "completed", markedUnread: false }, read),
      { wrapper: StrictMode },
    );

    // StrictMode runs mount -> simulated unmount -> remount (2 initial calls).
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    // Backoff retry must still fire after StrictMode remount and clear once resolved.
    expect(read).toHaveBeenCalledTimes(3);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(read).toHaveBeenCalledTimes(3);
  });
});
