/**
 * Approvals of a 1Password secret that the runtime has taken for a tab of this computer, for the tool's row in the
 * chat: the card of the request goes away once it is answered. No secret is here, only which request it was and when
 * the approval ends. Kept while the window is open, which is longer than any approval holds.
 */
import { useSyncExternalStore } from "react";
import type { ResolvedSecretHandleMetadata } from "@/lib/secretRequests";

export interface SecretApproval {
  sessionId: string;
  tabId: string;
  requestId: string;
  toolUseId: string | null;
  expiresAtMs: number;
}

let resolved = new Map<string, Pick<SecretApproval, "requestId" | "toolUseId" | "expiresAtMs">>();
let approvals: readonly SecretApproval[] = [];
const listeners = new Set<() => void>();

/** The secret was read, and its handle is about to be handed to the runtime with the answer. */
export function noteResolvedSecret(handle: ResolvedSecretHandleMetadata, ask: { requestId: string; toolUseId?: string | null }): void {
  resolved.set(handle.handleId, { requestId: ask.requestId, toolUseId: ask.toolUseId || null, expiresAtMs: handle.expiresAtMs });
}

/** The runtime took the answer: the approval is this tab's now. */
export function noteSecretApproved(handleId: string, sessionId: string, tabId: string): void {
  const known = resolved.get(handleId);
  if (!known) return;
  resolved.delete(handleId);
  approvals = [...approvals.filter((one) => one.expiresAtMs > Date.now()), { ...known, sessionId, tabId }];
  listeners.forEach((listener) => listener());
}

/** The approval that answered this tool call, if this window gave it. */
export function useSecretApproval(call: { callId: string; requestId: string }): SecretApproval | null {
  const all = useSyncExternalStore((listener) => { listeners.add(listener); return () => listeners.delete(listener); }, () => approvals);
  return all.find((one) => (one.toolUseId !== null && one.toolUseId === call.callId) || one.requestId === call.requestId) ?? null;
}

export function resetSecretApprovalsForTests(): void {
  resolved = new Map();
  approvals = [];
}
