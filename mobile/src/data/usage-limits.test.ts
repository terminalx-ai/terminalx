import { expect, it } from "vitest";
import type { QuotaWindowInfo, StatusQuotasResult } from "./phase4-types";
import { agentLimits, lastSevenDays, limitPhrase, pressureOf, tightestLimit, windowName } from "./usage-limits";

const NOW = Date.UTC(2026, 11, 10, 12);
const HOUR = 3_600_000;
const limit = (over: Partial<QuotaWindowInfo>): QuotaWindowInfo => ({ agent: "claude", key: "five_hour", label: "5h", usedPercent: 82, resetsAt: NOW + HOUR, windowMinutes: 300, updatedAt: NOW, stale: false, source: "oauth", ...over });
const account = (agent: string, label: string, windows: QuotaWindowInfo[], over = {}) => ({ agent, accountId: `${agent}-${label}`, label, windows, error: null, unavailable: false, ...over });
const quotas = (accounts: unknown[], windows: QuotaWindowInfo[] = []) => ({ revision: 1, windows, accounts }) as unknown as StatusQuotasResult;

it("says what is left, and finds the limit that ends first among every agent", () => {
  const limits = agentLimits(quotas([
    account("codex", "Local", [limit({ agent: "codex", usedPercent: 18 })]),
    account("claude", "Local", [limit({}), limit({ key: "seven_day", label: "7d", usedPercent: 36, windowMinutes: 10_080 })]),
  ]), NOW);
  expect(limits.map(({ name, account: of, rows }) => [name, of, rows.map((row) => [row.name, row.left])])).toEqual([
    ["Codex", null, [["5 hours", 82]]],
    ["Claude", null, [["5 hours", 18], ["Weekly", 64]]],
  ]);
  const tightest = tightestLimit(limits)!;
  expect([tightest.left, tightest.pressure, limitPhrase(tightest)]).toEqual([18, "warning", "Claude’s 5-hour limit"]);
});

it("does not count a limit whose window has ended, and says when an old one was read", () => {
  const [entry] = agentLimits(quotas([account("claude", "Local", [
    limit({ usedPercent: 100, resetsAt: NOW - HOUR, updatedAt: NOW - 2 * HOUR }),
    limit({ key: "seven_day", label: "7d", usedPercent: 40, resetsAt: NOW + 50 * HOUR, updatedAt: NOW - 2 * HOUR }),
  ])]), NOW);
  expect(entry!.rows.map(({ left, readAt }) => [left, readAt])).toEqual([[null, null], [60, NOW - 2 * HOUR]]);
  expect(tightestLimit([entry!])!.left).toBe(60);
});

it("names the account where an agent has more than one, and groups the limits of a computer that does not tell them apart", () => {
  expect(agentLimits(quotas([account("claude", "Local", []), account("claude", "Work", [])]), NOW).map((entry) => entry.account)).toEqual(["Local", "Work"]);
  expect(agentLimits(quotas([], [limit({}), limit({ agent: "codex" })]), NOW).map((entry) => [entry.name, entry.rows.length])).toEqual([["Claude", 1], ["Codex", 1]]);
  expect(tightestLimit(agentLimits(null, NOW))).toBeNull();
});

it("writes the computer's short names for a window in words", () => {
  expect(windowName({ key: "seven_day_opus", label: "7d Opus", windowMinutes: 10_080 })).toBe("Weekly, Opus");
  expect(windowName({ key: "weekly", label: "weekly", windowMinutes: 10_080 })).toBe("Weekly");
});

it("warns from 80 percent in use and alarms from 98", () => {
  expect([79, 80, 97, 98].map(pressureOf)).toEqual(["plain", "warning", "warning", "danger"]);
});

it("adds up the seven days to the last one, with the days nothing was used", () => {
  const day = (date: string, totalTokens: number, estimatedCostUsd?: number) => ({ day: date, totalTokens, claudeTokens: 0, codexTokens: 0, estimatedCostUsd });
  const week = lastSevenDays([day("2026-12-03", 900, 9), day("2026-12-04", 100, 1), day("2026-12-10", 300, 2.5)], "2026-12-10")!;
  expect(week.days.map(({ tokens }) => tokens)).toEqual([100, 0, 0, 0, 0, 0, 300]);
  expect([week.tokens, week.cost]).toEqual([400, 3.5]);
  // A computer from before says no cost for a day: none is made up.
  expect(lastSevenDays([day("2026-12-10", 300)], "2026-12-10")!.cost).toBeNull();
});
