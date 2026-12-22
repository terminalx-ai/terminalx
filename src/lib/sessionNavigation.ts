import { bucketSessions, type DashboardSession } from "./dashboard";
import { setSelectedAgent } from "./terminal";
import { compareMessageActivity, type MessageActivity } from "./messageActivity";
import { getAccount } from "./account";
import { attentionTab, isCloudDashboardSession, getCloudDashboard, openCloudSession } from "./cloudDashboard";
import { getSessionPipelines, withPipelines } from "./issuePipeline";
import { organizationVisibility } from "./organizationVisibility";
import { getPrefs } from "./prefs";
import { getSessionStore, selectSession } from "./sessions";
import { customSessionOrder, getSidebarOrder, type SidebarOrder } from "./sidebarOrder";
import { getMachineDashboard, isMachineDashboardSession, openMachineSession } from "./machineDashboard";
import { isCloudKey, isLocalKey, isMachineKey } from "@/types/target";

interface SessionDestination extends MessageActivity {
  id: string;
  archived?: boolean;
}

export function orderedVisibleSessions(sessions: readonly SessionDestination[], order: SidebarOrder = getSidebarOrder()): SessionDestination[] {
  const active = sessions.filter((session) => !session.archived);
  const recent = (a: SessionDestination, b: SessionDestination) => compareMessageActivity(a, b, a.id, b.id);
  return order.custom
    ? [...customSessionOrder(active.filter((s) => isLocalKey(s.id)), order), ...active.filter((s) => !isLocalKey(s.id)).sort(recent)]
    : active.sort(recent);
}

/**
 * Follow the sidebar ordering preference. Wrap in either direction; skip archives.
 * A custom order is this Mac's; cloud and machine sessions follow it by recent activity.
 */
export function adjacentSession(sessions: readonly SessionDestination[], current: string | null, direction: 1 | -1, order: SidebarOrder = getSidebarOrder()): string | null {
  const visible = orderedVisibleSessions(sessions, order);
  if (!visible.length) return null;
  const index = visible.findIndex((session) => session.id === current);
  const next = index < 0 ? (direction === 1 ? 0 : visible.length - 1) : (index + direction + visible.length) % visible.length;
  return visible[next].id;
}

function allVisibleSessions() {
  const store = getSessionStore();
  const hiddenProjects = new Set(store.projects.filter((project) => project.archived).map((project) => project.path));
  const { visibleIds } = organizationVisibility(getAccount().status, getPrefs(), store.selectedSessionId);
  return {
    store,
    sessions: [
      ...store.sessions.filter((session) => !hiddenProjects.has(session.projectPath)),
      ...getCloudDashboard().filter((session) => visibleIds.has(session.orgId)),
      // Sessions on paired machines (PRO-346).
      ...getMachineDashboard(),
    ],
  };
}

function openSessionDestination(id: string) {
  if (isCloudKey(id)) openCloudSession(id);
  else if (isMachineKey(id)) openMachineSession(id);
  else selectSession(id);
}

export function stepVisibleSession(direction: 1 | -1) {
  const { store, sessions } = allVisibleSessions();
  const next = adjacentSession(sessions, store.selectedSessionId, direction);
  if (next) openSessionDestination(next);
}

let activeQuickJumpOwner: symbol | null = null;
let activeSidebarQuickJumpSlots: ReadonlyMap<string, number> | null = null;

/** Publish the active sidebar's 1–9 quick-jump mapping so nav.session1..9 follow the visible grouping. */
export function setActiveSidebarQuickJumpSlots(owner: symbol, slots: ReadonlyMap<string, number> | null) {
  if (slots === null) {
    if (activeQuickJumpOwner === owner) {
      activeQuickJumpOwner = null;
      activeSidebarQuickJumpSlots = null;
    }
    return;
  }
  activeQuickJumpOwner = owner;
  activeSidebarQuickJumpSlots = slots;
}

/** Jump directly to the 0-based Nth visible session in sidebar order (PRO-134). */
export function selectVisibleSessionAt(index: number): string | null {
  if (index < 0) return null;
  if (activeSidebarQuickJumpSlots !== null) {
    const slot = index + 1;
    for (const [id, num] of activeSidebarQuickJumpSlots) {
      if (num === slot) {
        openSessionDestination(id);
        return id;
      }
    }
    return null;
  }
  const { sessions } = allVisibleSessions();
  const visible = orderedVisibleSessions(sessions);
  const target = visible[index];
  if (!target) return null;
  openSessionDestination(target.id);
  return target.id;
}

/** The Needs you column's order, wrapping once and excluding archives. */
export function nextAttentionSession<T extends DashboardSession>(sessions: T[], current: string | null): T | null {
  const waiting = bucketSessions(sessions).needs;
  if (!waiting.length) return null;
  return waiting[(waiting.findIndex((session) => session.id === current) + 1) % waiting.length];
}

export function stepAttentionSession() {
  const store = getSessionStore();
  const { visibleIds } = organizationVisibility(getAccount().status, getPrefs(), store.selectedSessionId);
  const next = nextAttentionSession<DashboardSession>(withPipelines<DashboardSession>([
    ...store.sessions,
    ...getCloudDashboard().filter((session) => visibleIds.has(session.orgId)),
    ...getMachineDashboard(),
  ], getSessionPipelines()), store.selectedSessionId);
  if (!next) return;
  if (isCloudDashboardSession(next)) openCloudSession(next.key, attentionTab(next)?.tabId);
  else if (isMachineDashboardSession(next)) openMachineSession(next.key);
  else {
    selectSession(next.id);
    const session = store.sessions.find((entry) => entry.id === next.id);
    const tab = session?.tabs.find((entry) => entry.status === "waiting");
    if (tab) setSelectedAgent(next.id, tab.id);
  }
}
