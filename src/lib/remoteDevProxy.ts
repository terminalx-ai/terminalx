/**
 * Typed Tauri IPC wrappers for remote dev server loopback proxies,
 * sandboxed `artifact://` previews, and React-Fiber visual annotation
 * composer injection (PRO-615).
 */
import { invoke } from "@tauri-apps/api/core";
import { getDraft, notifyDraftInjected, setDraft } from "@/lib/drafts";
import { getSessionStore } from "@/lib/sessions";
import { selectSessionTab } from "@/lib/terminal";

export type ProxyProtocol = "http" | "socks5";

export type ProxyMappingState =
  | { kind: "starting" }
  | { kind: "active"; localAddr: string }
  | { kind: "unhealthy"; reason: string }
  | { kind: "closed" };

export interface RemotePortMapping {
  id: string;
  sessionId: string;
  remoteHost: string;
  remotePort: number;
  localPort: number;
  protocol: ProxyProtocol;
  label?: string;
  state: ProxyMappingState;
}

export interface StartRemoteDevProxyInput {
  id?: string;
  sessionId: string;
  remoteHost: string;
  remotePort: number;
  protocol: ProxyProtocol;
  localUpstreamPort?: number;
  label?: string;
}

export type ArtifactSourceKind = "directory" | "memory";

export interface RegisteredArtifact {
  artifactId: string;
  origin: string;
  entryUrl: string;
  sourceKind: ArtifactSourceKind;
}

const ARTIFACT_URL_RE = /^artifact:\/\/[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?(?:\/.*)?$/i;

/** Whether `url` targets TerminalX's sandboxed `artifact://` preview protocol. */
export function isArtifactPreviewUrl(url: string): boolean {
  return ARTIFACT_URL_RE.test(url.trim());
}

/** Start a local `127.0.0.1` loopback HTTP or SOCKS5 dev proxy via Tauri IPC. */
export async function startRemoteDevProxy(
  input: StartRemoteDevProxyInput,
): Promise<RemotePortMapping> {
  return invoke<RemotePortMapping>("start_remote_dev_proxy", { input });
}

/** Stop and remove a live loopback remote dev proxy mapping by ID. */
export async function stopRemoteDevProxy(mappingId: string): Promise<boolean> {
  return invoke<boolean>("stop_remote_dev_proxy", { mappingId });
}

/** List live loopback remote dev proxies (all or scoped to `sessionId`). */
export async function listRemoteDevProxies(
  sessionId?: string | null,
): Promise<RemotePortMapping[]> {
  return invoke<RemotePortMapping[]>("list_remote_dev_proxies", {
    sessionId: sessionId ?? null,
  });
}

/** Register a local directory to be served at `artifact://<artifactId>/`. */
export async function registerArtifactPreview(
  artifactId: string,
  rootDir: string,
): Promise<RegisteredArtifact> {
  return invoke<RegisteredArtifact>("register_artifact_preview", {
    artifactId,
    rootDir,
  });
}

/** Unregister a previously registered `artifact://<artifactId>/` preview. */
export async function unregisterArtifactPreview(artifactId: string): Promise<boolean> {
  return invoke<boolean>("unregister_artifact_preview", { artifactId });
}

/**
 * Inject a formatted React-Fiber visual annotation block into the active
 * session composer draft and notify the mounted composer via `notifyDraftInjected`.
 */
export function injectVisualAnnotationIntoComposer(
  sessionId: string,
  promptBlock: string,
  tabId?: string | null,
): string | null {
  const trimmed = promptBlock.trim();
  if (!trimmed) return null;

  const session = getSessionStore().sessions.find((s) => s.id === sessionId);
  const targetTabId = tabId ?? session?.activeTab ?? session?.tabs[0]?.id ?? null;
  if (!targetTabId) return null;

  const existing = getDraft(targetTabId);
  const merged = existing.trim() ? `${existing.trimEnd()}\n\n${trimmed}` : trimmed;
  setDraft(targetTabId, merged);
  notifyDraftInjected(targetTabId);
  selectSessionTab(sessionId, { kind: "agent", id: targetTabId });
  return targetTabId;
}
