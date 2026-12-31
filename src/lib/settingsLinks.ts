/**
 * The way from a message elsewhere in the app to an organization's page in
 * Settings → Organizations (PRO-107), and on it to its Agent logins. The
 * shell opens Settings on the request; the Organizations section opens the
 * page of the organization it names, and the logins section scrolls itself
 * into view when it takes the request, which may be after it has mounted.
 */
import type { AgentLoginProvider } from "@/lib/api";
import type { SettingId } from "@/components/settings/settingsRegistry";

const OPEN_ORGANIZATION_SETTINGS = "terminalx:open-organization-settings";
const AGENT_LOGIN_CHANGED = "terminalx:agent-login-changed";

export interface AgentLoginChangedDetail {
  organizationId: string;
  provider: AgentLoginProvider;
  connected: boolean;
}

/** Notify open cloud views that an organization's agent login was connected or disconnected. */
export function notifyAgentLoginChanged(organizationId: string, provider: AgentLoginProvider, connected: boolean): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<AgentLoginChangedDetail>(AGENT_LOGIN_CHANGED, {
      detail: { organizationId, provider, connected },
    }),
  );
}

export function onAgentLoginChanged(listener: (detail: AgentLoginChangedDetail) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (event: Event) => listener((event as CustomEvent<AgentLoginChangedDetail>).detail);
  window.addEventListener(AGENT_LOGIN_CHANGED, handler);
  return () => window.removeEventListener(AGENT_LOGIN_CHANGED, handler);
}

/** The page asked for: an organization's id, or null for the active one. Undefined: none asked for. */
let wantedOrganization: string | null | undefined;
/** Whose Agent logins should come into view: an organization's id, or null for whichever page opens; and an agent to sign in again there. */
let wantedLogins: { organizationId: string | null; signIn: AgentLoginProvider | null } | null = null;
/** The agent a taken request asked to sign in again, for the logins section that took it. */
let wantedSignIn: { organizationId: string; agent: AgentLoginProvider } | null = null;

export type OrganizationSettingsRow = "organizations.overview" | "organizations.agentLogins" | "organizations.billing" | "organizations.providers";

function request(organizationId: string | null, row: OrganizationSettingsRow, signIn: AgentLoginProvider | null = null): void {
  wantedOrganization = organizationId;
  // A request replaces whatever an earlier one asked for, the logins coming into view included.
  wantedLogins = row === "organizations.agentLogins" ? { organizationId, signIn } : null;
  wantedSignIn = null;
  window.dispatchEvent(new CustomEvent(OPEN_ORGANIZATION_SETTINGS, { detail: row }));
}

/** Open `organizationId`'s page in Settings (the active organization's when null). */
export function openOrganizationSettings(organizationId: string | null): void {
  request(organizationId, "organizations.overview");
}

/** Open `organizationId`'s Billing page in Settings (PRO-146). */
export function openOrganizationBilling(organizationId: string | null): void {
  request(organizationId, "organizations.billing");
}

/** Open `organizationId`'s Cloud compute providers page in Settings (PRO-146). */
export function openOrganizationProviders(organizationId: string | null): void {
  request(organizationId, "organizations.providers");
}

/**
 * Open `organizationId`'s page at its Agent logins: the organization a workspace or message belongs to. With `signIn`,
 * that agent's sign-in is opened there too (#667), at the consent it always asks for first.
 */
export function openAgentLogins(organizationId: string | null, signIn: AgentLoginProvider | null = null): void {
  request(organizationId, "organizations.agentLogins", signIn);
}

export function onOpenOrganizationSettings(listener: (row: OrganizationSettingsRow) => void): () => void {
  const handler = (event: Event) => listener((event as CustomEvent<OrganizationSettingsRow>).detail);
  window.addEventListener(OPEN_ORGANIZATION_SETTINGS, handler);
  return () => window.removeEventListener(OPEN_ORGANIZATION_SETTINGS, handler);
}

/** The page asked for, once per request: an organization's id, null for the active one, undefined when none was. */
export function takeOrganizationRequest(): string | null | undefined {
  const was = wantedOrganization;
  wantedOrganization = undefined;
  return was;
}

/**
 * Drop a request for the logins to come into view that no page will take
 * (the organization it named has no page here), so it never scrolls a page
 * opened later by hand.
 */
export function forgetAgentLoginsRequest(): void {
  wantedLogins = null;
  wantedSignIn = null;
}

/** True once per request, and only for the organization it named (any, when it named none). */
export function takeAgentLoginsRequest(organizationId: string): boolean {
  if (!wantedLogins || (wantedLogins.organizationId !== null && wantedLogins.organizationId !== organizationId)) return false;
  wantedSignIn = wantedLogins.signIn ? { organizationId, agent: wantedLogins.signIn } : null;
  wantedLogins = null;
  return true;
}

/** The agent the request just taken for `organizationId` asked to sign in again, once; null when it asked for none. */
export function takeAgentLoginsSignIn(organizationId: string): AgentLoginProvider | null {
  if (wantedSignIn?.organizationId !== organizationId) return null;
  const agent = wantedSignIn.agent;
  wantedSignIn = null;
  return agent;
}

// ---- Links to any setting row (PRO-127): terminalx://settings/<row-id>[?enable=1]

/** The scheme and host every setting link starts with. */
export const SETTING_LINK_PREFIX = "terminalx://settings/";
const OPEN_SETTING_ROW = "terminalx:open-setting-row";

/**
 * `terminalx://settings/<row-id>`: opens Settings at that row. The id is a registry row id, e.g. `general.sounds`.
 * Only this side builds links. A link coming in is checked by the native side (desktop_links.rs) and followed by
 * settingsDeepLink.ts, so there is one parser, not two.
 */
export function buildSettingLink(id: SettingId): string {
  return `${SETTING_LINK_PREFIX}${id}`;
}

export type EnableSettingResult = "enabled" | "not-linkable" | "unknown";

/**
 * Turn a setting on through its row's existing setter. Only rows the registry
 * marks `linkable` can be: every other row, and any id that is not a row,
 * changes nothing. The allowlist is the boundary for links from other apps.
 */
export async function enableSetting(id: string): Promise<EnableSettingResult> {
  if (typeof id !== "string") return "unknown";
  const { settingById } = await import("@/components/settings/settingsRegistry");
  const row = settingById(id);
  if (!row) return "unknown";
  if (!row.linkable) return "not-linkable";
  await row.linkable.enable();
  return "enabled";
}

/** Ask the shell to open Settings at a row (the toast's Open setting, a followed link). */
export function openSettingRow(id: SettingId): void {
  window.dispatchEvent(new CustomEvent(OPEN_SETTING_ROW, { detail: id }));
}

export function onOpenSettingRow(listener: (id: SettingId) => void): () => void {
  const handler = (event: Event) => listener((event as CustomEvent<SettingId>).detail);
  window.addEventListener(OPEN_SETTING_ROW, handler);
  return () => window.removeEventListener(OPEN_SETTING_ROW, handler);
}

const OPEN_STATS_SETTINGS = "terminalx:open-stats-settings";

/** Ask the shell to open Settings → Usage & usage (PRO-463): a session's cost popover links there. */
export function openStatsSettings(): void {
  window.dispatchEvent(new Event(OPEN_STATS_SETTINGS));
}

export function onStatsSettingsRequest(listener: () => void): () => void {
  window.addEventListener(OPEN_STATS_SETTINGS, listener);
  return () => window.removeEventListener(OPEN_STATS_SETTINGS, listener);
}
