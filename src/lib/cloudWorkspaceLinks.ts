import type { CloudWorkspace } from "@/lib/api";
import { copyText } from "@/lib/clipboard";

export interface WorkspaceLink {
  org: string;
  number: number;
  session?: string;
  tab?: string;
  turn?: string;
}

export interface CloudSessionLinkTarget {
  session?: string | null;
  tab?: string | null;
  turn?: string | null;
}

export interface ResolvedWorkspaceLink {
  orgId: string;
  workspaceId: string;
  slug?: string;
  redirectedFromSlug?: string | null;
  number?: number;
  name?: string;
  ownerName?: string | null;
  organizationName?: string;
}

export const DEFAULT_CONSOLE_ORIGIN = "https://console.terminalx.ai";
export const ORGANIZATION_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;

export function isValidOrganizationSlug(value: string): boolean {
  return value.length >= 3 && value.length <= 40 && ORGANIZATION_SLUG_PATTERN.test(value);
}

export function suggestOrganizationSlug(name: string): string {
  const raw = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  if (!raw) return "organization";
  if (raw.length < 3) return `${raw}-org`;
  return raw;
}

export function workspaceLabel(workspace: Pick<CloudWorkspace, "name" | "number">): string {
  return workspace.number ? `#${workspace.number} · ${workspace.name}` : workspace.name;
}

export function workspaceOwner(workspace: Pick<CloudWorkspace, "ownerName" | "createdBy" | "creator">): string | null {
  return workspace.ownerName || workspace.creator?.displayName || workspace.createdBy || null;
}

export function workspaceWebUrl(
  workspace: Pick<CloudWorkspace, "webUrl" | "number">,
  orgSlug?: string | null,
  origin = DEFAULT_CONSOLE_ORIGIN,
): string | null {
  if (workspace.webUrl) return workspace.webUrl;
  if (orgSlug && workspace.number && isValidOrganizationSlug(orgSlug)) {
    return `${origin.replace(/\/+$/, "")}/o/${orgSlug}/w/${workspace.number}`;
  }
  return null;
}

export function cloudSessionWebUrl(
  workspace: Pick<CloudWorkspace, "webUrl" | "number">,
  orgSlug?: string | null,
  target?: CloudSessionLinkTarget | null,
  origin = DEFAULT_CONSOLE_ORIGIN,
): string | null {
  const base = workspaceWebUrl(workspace, orgSlug, origin);
  if (!base) return null;
  if (!target?.session) return base;
  const params = new URLSearchParams();
  params.set("session", target.session);
  if (target.tab) params.set("tab", target.tab);
  if (target.turn) params.set("turn", target.turn);
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}${params.toString()}`;
}

export async function copyWorkspaceLink(
  workspace: Pick<CloudWorkspace, "webUrl" | "number">,
  orgSlug?: string | null,
): Promise<string> {
  const url = workspaceWebUrl(workspace, orgSlug);
  if (!url) throw new Error("Refresh this workspace to get its link.");
  await copyText(url);
  return url;
}
