import type { Tone } from "@/components/ui/page";
import { formatResetsIn, type QuotaWindowPace } from "./portfolioData";

/** Whether an account's limit lasts until it resets, in words. What cannot be worked out is never said to be fine. */
export function lasts(window: QuotaWindowPace): { label: string; tone: Tone; tight: boolean } {
  if (window.status === "exhausted") return { label: "Used up", tone: "failed", tight: true };
  if (window.emptyBeforeReset && window.emptyInHours != null) return { label: `Empty in ${formatResetsIn(window.emptyInHours)}`, tone: "failed", tight: true };
  if (window.status === "over") return { label: "Into the reserve", tone: "failed", tight: true };
  if ((window.xBudget ?? 0) > 1) return { label: "A little fast", tone: "attention", tight: true };
  if (window.status === "unknown") return { label: "Not used now", tone: "neutral", tight: false };
  return window.status === "headroom" ? { label: "Room to spare", tone: "done", tight: false } : { label: "Lasts", tone: "done", tight: false };
}

const RANK: Record<QuotaWindowPace["status"], number> = { exhausted: 4, over: 3, ok: 2, headroom: 1, unknown: 0 };

/** The account that is worst off, or none when every one lasts. */
export function tightest(windows: readonly QuotaWindowPace[]): QuotaWindowPace | null {
  return [...windows].filter((window) => lasts(window).tight).sort((a, b) => RANK[b.status] - RANK[a.status] || (b.xBudget ?? -1) - (a.xBudget ?? -1))[0] ?? null;
}

export const providerOf = (item: { providerLabel?: string; agent: string }) => item.providerLabel || item.agent;
