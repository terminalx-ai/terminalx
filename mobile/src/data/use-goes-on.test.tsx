// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GOES_ON_GRACE_MS } from "@terminalx/portable/goesOn";
import { stage } from "@mobile/ui/testing/kit";
import type { SessionSummary } from "./host-api";
import { chatRows } from "./session-list";
import { useGoesOnRunOut } from "./use-goes-on";

const page = stage();
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function List({ sessions }: { sessions: SessionSummary[] }) {
  useGoesOnRunOut(sessions);
  return <>{chatRows(sessions).map((row) => row.status.words).join()}</>;
}
const cutOff = (goesOnAt: number | null) => [{ id: "a", title: "A", project: "p", worktree: "", modified: "", rowStatus: { tabs: [{ status: "in_progress", activity: "going_on" }] }, tabs: [{ id: "t", harness: "claude", status: "waiting", goesOnAt }] }] as SessionSummary[];

it("draws a list again when the time of a chat has run out, though no news came from the computer", async () => {
  await page.show(<List sessions={cutOff(Date.now() + 10_000)} />);
  expect(page.container.textContent).toBe("Working");
  await act(async () => { vi.advanceTimersByTime(10_000 + GOES_ON_GRACE_MS - 1); });
  expect(page.container.textContent).toBe("Working");
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(page.container.textContent).toBe("Needs you");
  expect(vi.getTimerCount()).toBe(0);
});

it("waits for nothing when no chat goes on by itself, and does not spin on a time far away", async () => {
  await page.show(<List sessions={cutOff(null)} />);
  expect(vi.getTimerCount()).toBe(0);
  await page.show(<List sessions={cutOff(Date.now() + 90 * 24 * 60 * 60 * 1000)} />);
  await act(async () => { vi.advanceTimersByTime(1000); });
  expect(vi.getTimerCount()).toBe(1);
});

it("leaves no timer for a tab that failed and whose time to go on has passed", async () => {
  const both = cutOff(Date.now() - GOES_ON_GRACE_MS - 1);
  both[0].tabs[0].turnFailed = true;
  await page.show(<List sessions={both} />);
  expect(page.container.textContent).toBe("Failed");
  expect(vi.getTimerCount()).toBe(0);
});
