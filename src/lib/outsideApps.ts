import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { hostFamily } from "@/lib/platform";
import type { PlatformFamily } from "@terminalx/portable/platformProfiles";
import type { AuthorizedClientView, GoesTo, OutsideAccess } from "@/lib/externalMcp";

/** Apps on this computer. They start TerminalX's MCP server themselves, so they need no address and no sign-in. */
export type LocalAppId = "chatgpt" | "claudeDesktop" | "claudeCode" | "cursor";
/** Apps that run elsewhere and reach TerminalX over the internet. */
export type WebAppId = "chatgptWeb" | "claudeWeb" | "grokBot" | "other";
export type OutsideAppId = LocalAppId | WebAppId;

export interface LocalAppView {
  app: LocalAppId;
  installed: boolean;
  file: string;
  connection: "none" | "connected" | "outdated" | "theirOwn" | "unreadable";
  access?: OutsideAccess | null;
}

export const outsideApps = {
  list: () => invoke<LocalAppView[]>("outside_apps_list"),
  connect: (app: LocalAppId, access: OutsideAccess) => invoke<LocalAppView>("outside_apps_connect", { app, access }),
  disconnect: (app: LocalAppId) => invoke<LocalAppView>("outside_apps_disconnect", { app }),
};

export interface OutsideAppInfo {
  id: OutsideAppId;
  name: string;
  /** Its logo in `AgentMark`; the generic one without it. */
  mark: string;
  /** What to do so that a running app sees the new server. */
  afterwards?: string;
}

export const LOCAL_APPS: readonly (OutsideAppInfo & { id: LocalAppId })[] = [
  { id: "chatgpt", name: "ChatGPT app and Codex", mark: "codex", afterwards: "Quit ChatGPT and open it again, so that it finds TerminalX. A new Codex chat finds it by itself." },
  { id: "claudeDesktop", name: "Claude app", mark: "claude", afterwards: "Quit Claude and open it again, so that it finds TerminalX." },
  { id: "claudeCode", name: "Claude Code", mark: "claude", afterwards: "Every Claude Code you start from now on finds TerminalX." },
  { id: "cursor", name: "Cursor", mark: "cursor", afterwards: "Cursor finds TerminalX by itself. If it asks, turn “terminalx” on under Settings, MCP." },
];

export const WEB_APPS: readonly (OutsideAppInfo & { id: WebAppId })[] = [
  { id: "chatgptWeb", name: "ChatGPT", mark: "codex" },
  { id: "claudeWeb", name: "Claude", mark: "claude" },
  { id: "grokBot", name: "Grok Bot", mark: "grok" },
  { id: "other", name: "Another app", mark: "" },
];

export const outsideAppInfo = (id: OutsideAppId): OutsideAppInfo => [...LOCAL_APPS, ...WEB_APPS].find((app) => app.id === id)!;
export const isLocalApp = (id: OutsideAppId): id is LocalAppId => LOCAL_APPS.some((app) => app.id === id);

/** A first request that shows what the connection is for. */
export const FIRST_REQUEST = "Use TerminalX: list my projects, start an agent on the one I worked on last to find its three weakest tests, and tell me what it says.";

/** What to do in an app on the web once the address answers, and the link that starts it. */
export function webAppStep(id: WebAppId, address: string): { how: string; button?: string; link?: string; copies?: { text: string; what: string } } {
  switch (id) {
    case "claudeWeb":
      return {
        how: "Claude opens with the name and address filled in. Press Add there, then Connect.",
        button: "Open Claude",
        link: `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=TerminalX&connectorUrl=${encodeURIComponent(address)}`,
      };
    case "chatgptWeb":
      return {
        how: "Press +, then Add custom MCP server. Name it TerminalX, paste the address and press Connect.",
        button: "Copy address and open ChatGPT",
        link: "https://chatgpt.com/plugins",
        copies: { text: address, what: "address" },
      };
    case "grokBot": {
      const message = `Add a custom connector named TerminalX with this MCP server address, then connect it: ${address}`;
      return {
        how: "Grok Bot opens with a message ready. Send it, then press Connect when it asks.",
        button: "Open Grok Bot",
        link: `grokbot://app/v1/prompt?text=${encodeURIComponent(message)}`,
        copies: { text: message, what: "message" },
      };
    }
    case "other":
      return { how: "Give the app this address as a remote MCP server. It has to know how to sign in (OAuth).", button: "Copy address", copies: { text: address, what: "address" } };
  }
}

/** cloudflared's own install command for a system; Linux has a package per distribution, so it gets the docs instead. */
export function cloudflaredInstallCommand(family: PlatformFamily | null = hostFamily): string | null {
  if (family === "windows") return "winget install --id Cloudflare.cloudflared";
  if (family === "macos") return "brew install cloudflared";
  return null;
}
export const CLOUDFLARED_INSTALL_URL = "https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/downloads/";

const KNOWN_WEBSITES = ["chatgpt.com", "openai.com", "claude.ai", "claude.com", "grok.com", "x.ai", "cursor.com"];
/** A website of an app this dialog offers. Any other may be fine too, but the person should look twice. */
export function knownDestination(goesTo: GoesTo): boolean {
  if (goesTo.kind === "thisComputer") return true;
  if (goesTo.kind === "app") return goesTo.name === "cursor" || goesTo.name === "grokbot";
  return KNOWN_WEBSITES.some((site) => goesTo.name === site || goesTo.name.endsWith(`.${site}`));
}

export function destinationName(goesTo: GoesTo | null | undefined): string {
  if (!goesTo) return "";
  if (goesTo.kind === "website") return goesTo.name;
  return goesTo.kind === "thisComputer" ? "an app on this computer" : `the app that opens ${goesTo.name}: links`;
}

export const NO_ACCESS: OutsideAccess = { work: false, machines: false, cloud: false };

export function accessOfScopes(scopes: readonly string[]): OutsideAccess {
  return { work: scopes.includes("mcp:write"), machines: scopes.includes("mcp:machines"), cloud: scopes.includes("mcp:cloud") };
}

export function accessWords(access: OutsideAccess | null | undefined): string {
  if (!access) return "";
  const also = [access.machines && "your other computers", access.cloud && "your cloud VMs"].filter(Boolean).join(" and ");
  return `${access.work ? "Starts and steers work" : "Only looks"}${also ? `, also on ${also}` : ""}`;
}

/** An app that signed in at an address that is gone: it has to be given the new one. */
export function lostItsAddress(client: AuthorizedClientView, base: string | null): boolean {
  if (!client.address || client.goesTo?.kind === "thisComputer") return false;
  return client.address.replace(/\/$/, "") !== base;
}

export const baseOf = (effectiveUrl: string | null | undefined): string | null => effectiveUrl?.replace(/\/mcp$/, "") ?? null;

// ---- the dialog, opened from the command palette and from Settings

interface ConnectState {
  open: boolean;
  /** Chosen already, for “Reconnect”. */
  app: OutsideAppId | null;
  /** What the person last chose here, which a sign-in that follows starts from. */
  access: OutsideAccess;
}
const initial: ConnectState = { open: false, app: null, access: { ...NO_ACCESS, work: true } };
let state = initial;
const listeners = new Set<() => void>();
function set(next: Partial<ConnectState>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const useConnectDialog = (): ConnectState => useSyncExternalStore(subscribe, () => state, () => initial);
export const openConnectDialog = (app: OutsideAppId | null = null) => set({ open: true, app });
export const closeConnectDialog = () => set({ open: false, app: null });
export const chooseAccess = (access: OutsideAccess) => set({ access });
export const chosenAccess = () => state.access;
/** Tests only. */
export const resetConnectDialogForTests = () => set(initial);
