import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentEvent } from "@/types/events";
import { gh } from "./api";
import { useOverviewPullRequests } from "./useOverviewPullRequests";

vi.mock("./api", () => ({ gh: { associationsBatch: vi.fn(), overview: vi.fn() } }));

const url = (number: number) => `https://github.com/terminalx-ai/terminalx/pull/${number}`;
const events = [{ payload: { type: "assistant_text", text: [
  JSON.stringify([{ number: 1908, title: "Old title", state: "OPEN", url: url(1908) }]),
  url(967), url(1909),
].join("\n") } }] as AgentEvent[];
const pr = (number: number, state: "MERGED" | "CLOSED" | "OPEN", draft = false) =>
  ({ number, title: `Title ${number}`, url: url(number), state, draft });
const advance = async (ms = 350) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(gh.associationsBatch).mockResolvedValue({});
  vi.mocked(gh.overview).mockResolvedValue([pr(1908, "MERGED"), pr(1909, "MERGED"), pr(967, "OPEN")]);
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
});

it("refreshes titles and states even with no recorded links, without polling on every event", async () => {
  const { result, rerender, unmount } = renderHook(({ status, version }) =>
    useOverviewPullRequests("/repo", "session", events, version, status),
    { initialProps: { status: "in_progress", version: 0 } });
  await advance();
  expect(gh.overview).toHaveBeenCalledWith("/repo", [url(1908), url(967), url(1909)]);
  expect(result.current.map((row) => [row.title, row.state])).toEqual([
    ["Title 1908", "merged"], ["Title 967", "open"], ["Title 1909", "merged"],
  ]);
  rerender({ status: "in_progress", version: 1 });
  await advance();
  expect(gh.overview).toHaveBeenCalledTimes(1);
  rerender({ status: "completed", version: 2 });
  await advance();
  expect(gh.overview).toHaveBeenCalledTimes(2);
  vi.mocked(gh.overview).mockRejectedValueOnce(new Error("offline"));
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(gh.overview).toHaveBeenCalledTimes(3);
  expect(result.current[0].state).toBe("merged");
  await advance(120_000);
  expect(gh.overview).toHaveBeenCalledTimes(4);
  unmount();
  window.dispatchEvent(new Event("focus"));
  await advance(120_000);
  expect(gh.overview).toHaveBeenCalledTimes(4);
});

it("keeps linked rows first, refreshes drafts and ignores late answers after switching sessions", async () => {
  vi.mocked(gh.associationsBatch).mockResolvedValue({
    session: [{ number: 1909, url: url(1909), head: "branch", scope: { kind: "local", cwd: "/repo" } }],
  });
  vi.mocked(gh.overview).mockResolvedValueOnce([pr(1909, "OPEN", true), pr(1908, "CLOSED", true)]);
  const { result, rerender } = renderHook((id: string | undefined) =>
    useOverviewPullRequests("/repo", id, events, 0, ""), { initialProps: "session" as string | undefined });
  await advance(0); // Let the association read commit before the debounced status request.
  await advance();
  expect(gh.overview).toHaveBeenLastCalledWith("/repo", [url(1909), url(1908), url(967)]);
  expect(result.current).toMatchObject([
    { number: 1909, state: "draft", source: "linked" },
    { number: 1908, state: "closed", source: "mentioned" },
    { number: 967, source: "mentioned" },
  ]);
  let resolve!: (rows: ReturnType<typeof pr>[]) => void;
  vi.mocked(gh.overview).mockReturnValueOnce(new Promise((done) => { resolve = done; }));
  window.dispatchEvent(new Event("focus"));
  rerender(undefined);
  await act(async () => { resolve([pr(1909, "MERGED")]); });
  await advance(120_000);
  expect(gh.overview).toHaveBeenCalledTimes(2);
  expect(result.current.find((row) => row.number === 1909)?.state).toBeUndefined();
});

it("uses a new merge result if the post-turn refresh fails, then accepts a fresh GitHub response", async () => {
  vi.mocked(gh.overview).mockResolvedValueOnce([pr(1909, "OPEN")]).mockRejectedValueOnce(new Error("offline"));
  const { result, rerender } = renderHook((completed: boolean) =>
    useOverviewPullRequests("/repo", "session", completed ? [
      ...events,
      { payload: { type: "assistant_text", text: `Merged [PR #1909](${url(1909)}) into main.` } } as AgentEvent,
    ] : events, Number(completed), completed ? "completed" : "in_progress"),
    { initialProps: false });
  const status = () => result.current.find((row) => row.number === 1909)?.state;
  await advance();
  expect(status()).toBe("open");
  rerender(true);
  await advance();
  expect(status()).toBe("merged");
  vi.mocked(gh.overview).mockResolvedValueOnce([pr(1909, "OPEN")]);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(status()).toBe("open");
});
