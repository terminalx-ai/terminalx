import { resetLastView, savePanelTab, savedPanelTab } from "@/lib/lastView";
import { resetPanelRequests, type PanelTab } from "@/lib/panelRequests";

export * from "@/lib/panelRequests";

/**
 * The tab a session's panel last showed, per session (PRO-130). Going back
 * to a session, or launching the app on it, opens its panel on that tab; a
 * cloud session's panel, drawn anew when its workspace reconnects, too
 * (Ports included). Kept with the last view, so it outlives a quit.
 */
const shown = new Map<string, PanelTab>();

export function rememberPanelTab(sessionId: string, tab: PanelTab) {
  if (shown.get(sessionId) === tab) return;
  shown.set(sessionId, tab);
  savePanelTab(sessionId, tab);
}

export function rememberedPanelTab(sessionId: string): PanelTab | null {
  return shown.get(sessionId) ?? savedPanelTab(sessionId);
}

/** Forgets every remembered and asked-for tab (tests). */
export function resetPanelTabs() {
  shown.clear();
  resetPanelRequests();
  resetLastView();
}
