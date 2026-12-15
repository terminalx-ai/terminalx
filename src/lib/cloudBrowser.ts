import { useEffect, useState } from "react";
import type { WorkspaceConnectionState, WorkspaceNotification, WorkspaceRpcClient } from "@terminalx/portable/workspace";
import type { PendingAsk } from "@/lib/transcript";

/**
 * Cloud browser for agents (PRO-209): agents in a cloud tab drive Chrome on
 * the workspace's cloud desktop through the runtime's `cloud_browser` MCP
 * server. Tabs that ask show one approval per browser session.
 */
export const CLOUD_BROWSER_SERVER = "cloud_browser";
export const CLOUD_BROWSER_OPEN_TOOL = `mcp__${CLOUD_BROWSER_SERVER}__open`;

/** The card that starts a browser session: one per session, never per click. */
export function isCloudBrowserAsk(ask: Pick<PendingAsk, "toolName">): boolean {
  return ask.toolName === CLOUD_BROWSER_OPEN_TOOL;
}

function text(input: unknown, name: string): string | null {
  if (!input || typeof input !== "object") return null;
  const value = (input as Record<string, unknown>)[name];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Where the session starts and the agent's stated plan, as the runtime asked. */
export function cloudBrowserAskDetail(ask: Pick<PendingAsk, "input">): { url: string | null; plan: string | null; agent: string } {
  return { url: text(ask.input, "url"), plan: text(ask.input, "plan"), agent: text(ask.input, "agent") ?? "The agent" };
}

/** What the Desktop tab shows while an agent drives the cloud desktop's browser. */
export interface CloudDesktopAgent {
  /** "Claude Code", "Codex". */
  agent: string;
  /** The tab the agent runs in. */
  tabTitle: string | null;
  /** "Clicking “Sign in”". */
  action: string | null;
  /** How many actions this browser session has taken. */
  actions: number;
  /** Someone took control: the agent waits until the desktop is handed back. */
  held: boolean;
}

/**
 * Whether the runtime offers the tool: off, on, on but missing the desktop
 * packages, or on while Chrome could not start with the runtime's pipe.
 */
export type CloudBrowserOffer = "off" | "on" | "packages-missing" | "unavailable";

export interface CloudDesktopAgentState {
  browser: CloudBrowserOffer;
  driving: CloudDesktopAgent | null;
}

const OFFERS: readonly CloudBrowserOffer[] = ["off", "on", "packages-missing", "unavailable"];

/** Parse a `desktop.agent` params payload or `desktop.takeControl`/`desktop.handBack` result. */
export function parseDesktopAgentParams(params: unknown): CloudDesktopAgentState | null {
  if (!params || typeof params !== "object") return null;
  const { browser, driving } = params as Record<string, unknown>;
  if (typeof browser !== "string" || !OFFERS.includes(browser as CloudBrowserOffer)) return null;
  if (driving === null || driving === undefined) return { browser: browser as CloudBrowserOffer, driving: null };
  if (typeof driving !== "object") return null;
  const d = driving as Record<string, unknown>;
  if (typeof d.agent !== "string" || !d.agent.trim()) return null;
  const actions = typeof d.actions === "number" && Number.isInteger(d.actions) && d.actions >= 0 ? d.actions : 0;
  return {
    browser: browser as CloudBrowserOffer,
    driving: {
      agent: d.agent.trim(),
      tabTitle: typeof d.tabTitle === "string" && d.tabTitle.trim() ? d.tabTitle.trim() : null,
      action: typeof d.action === "string" && d.action.trim() ? d.action.trim() : null,
      actions,
      held: d.held === true,
    },
  };
}

/** Read a `desktop.agent` notification. Anything malformed is ignored. */
export function parseDesktopAgent(event: WorkspaceNotification): CloudDesktopAgentState | null {
  if (event.event !== "desktop.agent") return null;
  return parseDesktopAgentParams(event.params);
}

/**
 * The runtime's last word on the tool, per workspace and in memory only, so
 * the workspace details card can say the environment lacks the packages.
 */
const offers = new Map<string, CloudBrowserOffer>();
const offerListeners = new Set<() => void>();

export function rememberCloudBrowserOffer(workspaceKey: string, offer: CloudBrowserOffer): void {
  if (offers.get(workspaceKey) === offer) return;
  offers.set(workspaceKey, offer);
  for (const listener of offerListeners) listener();
}

export function useCloudBrowserOffer(workspaceKey: string): CloudBrowserOffer | null {
  const [offer, setOffer] = useState(() => offers.get(workspaceKey) ?? null);
  useEffect(() => {
    const update = () => setOffer(offers.get(workspaceKey) ?? null);
    update();
    offerListeners.add(update);
    return () => { offerListeners.delete(update); };
  }, [workspaceKey]);
  return offer;
}

type AgentClient = Pick<WorkspaceRpcClient, "onNotification"> &
  Partial<Pick<WorkspaceRpcClient, "connection" | "onState">>;

interface StoredAgentEntry {
  state: CloudDesktopAgentState;
  generationKey: string | null;
}

/**
 * Full `desktop.agent` snapshot (`browser` + `driving`) persisted per workspace
 * and per client while the current link/generation stays live, so switching
 * tabs/sessions or toggling Right Panel never loses "You have control" / "Hand back".
 */
const workspaceAgentStates = new Map<string, StoredAgentEntry>();
const clientAgentStates = new WeakMap<object, StoredAgentEntry>();
const clientWorkspaceKeys = new WeakMap<object, Set<string>>();
const agentStateListeners = new Set<() => void>();

function notifyAgentStateListeners(): void {
  for (const listener of agentStateListeners) listener();
}

function generationKeyOf(connection: WorkspaceConnectionState | undefined): string | null {
  if (!connection) return null;
  if (connection.state !== "connected") return null;
  return `${connection.link}:${connection.runtimeGeneration}:${connection.runtimeEpoch ?? ""}`;
}

function readStoredAgentState(client: AgentClient | null, workspaceKey: string | null): CloudDesktopAgentState | null {
  if (!client) return null;
  const currentGen = generationKeyOf(client.connection);
  if (client.connection && client.connection.state !== "connected") return null;
  const matches = (entry: StoredAgentEntry | undefined): CloudDesktopAgentState | null => {
    if (!entry) return null;
    if (currentGen !== null && entry.generationKey !== null && entry.generationKey !== currentGen) return null;
    return entry.state;
  };
  if (workspaceKey) {
    const fromWorkspace = matches(workspaceAgentStates.get(workspaceKey));
    if (fromWorkspace) return fromWorkspace;
  }
  return matches(clientAgentStates.get(client));
}

function storeAgentState(client: object | null, workspaceKey: string | null, next: CloudDesktopAgentState, generationKey: string | null): void {
  const entry: StoredAgentEntry = { state: next, generationKey };
  if (workspaceKey) {
    workspaceAgentStates.set(workspaceKey, entry);
    rememberCloudBrowserOffer(workspaceKey, next.browser);
  }
  if (client) {
    clientAgentStates.set(client, entry);
    const keys = clientWorkspaceKeys.get(client);
    if (keys) {
      for (const key of keys) {
        workspaceAgentStates.set(key, entry);
        rememberCloudBrowserOffer(key, next.browser);
      }
    }
  }
  notifyAgentStateListeners();
}

function clearStoredAgentState(client: object | null, workspaceKey: string | null): void {
  let changed = false;
  if (workspaceKey && workspaceAgentStates.delete(workspaceKey)) changed = true;
  if (client) {
    if (clientAgentStates.delete(client)) changed = true;
    const keys = clientWorkspaceKeys.get(client);
    if (keys) {
      for (const key of keys) {
        if (workspaceAgentStates.delete(key)) changed = true;
      }
    }
  }
  if (changed) notifyAgentStateListeners();
}

/** Apply an RPC snapshot returned by `desktop.takeControl` / `desktop.handBack` immediately. */
export function applyCloudDesktopAgentResult(
  client: Partial<Pick<WorkspaceRpcClient, "connection">> | null,
  result: unknown,
  workspaceKey: string | null = null,
): CloudDesktopAgentState | null {
  const parsed = parseDesktopAgentParams(result);
  if (!parsed) return null;
  storeAgentState(client, workspaceKey, parsed, generationKeyOf(client?.connection));
  return parsed;
}

/** Reset the in-memory `desktop.agent` store (for tests). */
export function resetCloudDesktopAgentStore(): void {
  workspaceAgentStates.clear();
  offers.clear();
  notifyAgentStateListeners();
}

/** The latest `desktop.agent` state on this link; persisted across remounts until link/generation resets. */
export function useCloudDesktopAgent(client: AgentClient | null, workspaceKey: string | null): CloudDesktopAgentState | null {
  const [state, setState] = useState<CloudDesktopAgentState | null>(() => readStoredAgentState(client, workspaceKey));
  useEffect(() => {
    if (!client) {
      setState(null);
      return;
    }
    if (workspaceKey) {
      let keys = clientWorkspaceKeys.get(client);
      if (!keys) {
        keys = new Set();
        clientWorkspaceKeys.set(client, keys);
      }
      keys.add(workspaceKey);
    }
    const sync = () => setState(readStoredAgentState(client, workspaceKey));
    sync();
    agentStateListeners.add(sync);

    let lastGen = generationKeyOf(client.connection);
    const stopNotify = client.onNotification((event) => {
      const next = parseDesktopAgent(event);
      if (!next) return;
      storeAgentState(client, workspaceKey, next, generationKeyOf(client.connection));
    });
    const stopState = typeof client.onState === "function"
      ? client.onState((nextConnection) => {
        const nextGen = generationKeyOf(nextConnection);
        if (nextConnection.state !== "connected" || (lastGen !== null && nextGen !== lastGen)) {
          clearStoredAgentState(client, workspaceKey);
        }
        lastGen = nextGen;
        sync();
      })
      : null;

    return () => {
      agentStateListeners.delete(sync);
      stopNotify();
      stopState?.();
    };
  }, [client, workspaceKey]);
  return state;
}

/** The chat's "Open Desktop tab" on a cloud browser card; SessionView listens. */
export const OPEN_CLOUD_DESKTOP_EVENT = "terminalx:open-cloud-desktop";

const PENDING_CLOUD_DESKTOP_TTL_MS = 10_000;
let pendingCloudDesktop: { sideBySide?: boolean; at: number } | null = null;

export function openCloudDesktop(options?: { sideBySide?: boolean }): void {
  pendingCloudDesktop = { sideBySide: options?.sideBySide, at: Date.now() };
  window.dispatchEvent(new CustomEvent(OPEN_CLOUD_DESKTOP_EVENT, { detail: options }));
}

/** Inspect a recent pending `openCloudDesktop` request without consuming it. */
export function peekPendingCloudDesktop(): { sideBySide?: boolean } | null {
  const current = pendingCloudDesktop;
  if (!current || Date.now() - current.at > PENDING_CLOUD_DESKTOP_TTL_MS) return null;
  return { sideBySide: current.sideBySide };
}

/** Consume a recent `openCloudDesktop` request queued while the cloud session was mounting or connecting. */
export function consumePendingCloudDesktop(): { sideBySide?: boolean } | null {
  const current = pendingCloudDesktop;
  pendingCloudDesktop = null;
  if (!current || Date.now() - current.at > PENDING_CLOUD_DESKTOP_TTL_MS) return null;
  return { sideBySide: current.sideBySide };
}
