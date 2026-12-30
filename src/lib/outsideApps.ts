import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { hostFamily } from "@/lib/platform";
import type { PlatformFamily } from "@terminalx/portable/platformProfiles";
import type { AuthorizedClientView, ExternalMcpSettings, ExternalMcpStatusView, GoesTo, OutsideAccess, SignInRequest } from "@/lib/externalMcp";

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
/** What the fixed token may do, if that is less than what connected apps may do at most. */
export function narrowerToken({ readOnly, allowPairedMachines, allowCloud, token }: ExternalMcpSettings): OutsideAccess | null {
  if (!token) return null;
  const allowed: OutsideAccess = { work: !readOnly, machines: allowPairedMachines, cloud: allowCloud };
  const own: OutsideAccess = { work: allowed.work && token.work, machines: allowed.machines && token.machines, cloud: allowed.cloud && token.cloud };
  return own.work === allowed.work && own.machines === allowed.machines && own.cloud === allowed.cloud ? null : own;
}

/** Whether the access goes to a place this dialog knows. It says nothing about whose account there is asking, so a
 *  known place is no reason to trust a sign-in; an unknown one is a reason to look twice. */
export function knownDestination({ goesTo, outside }: Pick<SignInRequest, "goesTo" | "outside">): boolean {
  switch (goesTo.kind) {
    case "thisComputer": return true;
    case "anotherComputer": return false;
    case "app": return !outside && (goesTo.name === "cursor" || goesTo.name === "grokbot");
    case "website": return KNOWN_WEBSITES.some((site) => goesTo.name === site || goesTo.name.endsWith(`.${site}`));
  }
}

/** Which of the dialog's web apps a place belongs to, for its logo and for connecting it again. */
export function webAppOf(goesTo: GoesTo | null | undefined): WebAppId {
  if (goesTo?.kind === "app") return goesTo.name === "grokbot" ? "grokBot" : "other";
  if (goesTo?.kind !== "website") return "other";
  if (/(^|\.)(chatgpt|openai)\.com$/.test(goesTo.name)) return "chatgptWeb";
  if (/(^|\.)claude\.(ai|com)$/.test(goesTo.name)) return "claudeWeb";
  return /(^|\.)(grok\.com|x\.ai)$/.test(goesTo.name) ? "grokBot" : "other";
}

export function destinationName(goesTo: GoesTo | null | undefined): string {
  if (!goesTo) return "";
  if (goesTo.kind === "website") return goesTo.name;
  if (goesTo.kind === "thisComputer") return "an app on this computer";
  return goesTo.kind === "anotherComputer" ? "an app on the computer that has the sign-in page open" : `the app that opens ${goesTo.name}: links`;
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

/**
 * An app that signed in at an address that is gone: it has to be given the
 * new one. Only a temporary address goes. This computer's own and the
 * person's own keep leading here beside whichever is in effect, and come back
 * with the server while it is off.
 */
export function lostItsAddress(client: AuthorizedClientView, { settings, effectiveUrl }: Pick<ExternalMcpStatusView, "settings" | "effectiveUrl">): boolean {
  if (!client.address || client.goesTo?.kind === "thisComputer") return false;
  const base = (address: string | null | undefined) => address?.replace(/\/mcp$/, "").replace(/\/+$/, "");
  return ![`http://127.0.0.1:${settings.port}`, settings.publicUrl, effectiveUrl].some((kept) => base(kept) === base(client.address));
}

// ---- the dialog, opened from the command palette and from Settings

interface ConnectState {
  open: boolean;
  /** Chosen already, for “Reconnect”. */
  app: OutsideAppId | null;
  /** What the person last chose here. */
  access: OutsideAccess;
  /** The app the person has just been sent to, whose sign-in is expected. */
  expected: WebAppId | null;
}
const initial: ConnectState = { open: false, app: null, access: { ...NO_ACCESS, work: true }, expected: null };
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
export const closeConnectDialog = () => set({ open: false, app: null, expected: null });
export const chooseAccess = (access: OutsideAccess) => set({ access });
export const expectSignIn = (expected: WebAppId | null) => set({ expected });
/** What a sign-in starts with: the access the person chose a moment ago for that very app, or else the least there is. */
export function accessToStartWith(request: Pick<SignInRequest, "goesTo" | "outside">): OutsideAccess {
  const expected = state.expected !== null && knownDestination(request) && (state.expected === "other" || state.expected === webAppOf(request.goesTo));
  return expected ? state.access : NO_ACCESS;
}
/** Tests only. */
export const resetConnectDialogForTests = () => set(initial);
