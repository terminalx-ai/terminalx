import { useSyncExternalStore } from "react";
import { invoke } from "@/lib/api";
import { listen } from "@tauri-apps/api/event";
import { getAccount } from "@/lib/account";
import { copyText } from "@/lib/clipboard";

export type ShareRole = "viewer" | "driver";
export interface SharePerson {
  userId: string;
  displayName: string;
  email: string;
  emailVerified: boolean;
}
export interface ShareSettings {
  audience: "anyone" | "people" | "organization";
  role: ShareRole;
  people: { email: string; role: ShareRole }[];
  expiresAt: number;
  approveEachPerson: boolean;
  canApprove: boolean;
  maximumPeople: number;
  singleUse: boolean;
}
export interface ShareLink {
  id: string;
  url: string;
  settings: ShareSettings;
  directOnly: boolean;
  revoked: boolean;
  /** When the link's credential lapses: 24 hours after it was made, the latest its expiry may be set to. */
  credentialExpiresAt?: number;
}
export interface ShareState {
  active: boolean;
  links: ShareLink[] | null;
  people: {
    person: SharePerson;
    role: ShareRole;
    canApprove: boolean;
    admitted: boolean;
    connections: number;
    viewing: string[];
    typing: boolean;
    linkIds: string[];
    pendingLinkIds?: string[];
  }[];
  leases: { tabId: string; holder: SharePerson; expiresAt: number }[];
  notes: { id: string; author: SharePerson; text: string; createdAt: number }[];
  activity: { id: string; userId: string; action: string; createdAt: number }[];
  queue: { tabId: string; text: string; author: SharePerson }[];
}
export const EMPTY_SHARE: ShareState = {
  active: false,
  links: [],
  people: [],
  leases: [],
  notes: [],
  activity: [],
  queue: [],
};
const states = new Map<string, ShareState>();
const subscribers = new Set<() => void>();
let dialog: string | null = null;
let boot: Promise<void> | null = null;
function notify() {
  for (const listener of subscribers) listener();
}
const subscribe = (listener: () => void) => {
  subscribers.add(listener);
  return () => subscribers.delete(listener);
};
export function useShareDialog() {
  return useSyncExternalStore(
    subscribe,
    () => dialog,
    () => null,
  );
}
/** The session whose Share dialog is open, if one is. */
export function shownShareDialog(): string | null {
  return dialog;
}
export function openSessionShare(sessionId: string) {
  dialog = sessionId;
  notify();
}
export function closeSessionShare() {
  dialog = null;
  notify();
}
export function useLocalShare(sessionId: string) {
  return useSyncExternalStore(
    subscribe,
    () => states.get(sessionId) ?? EMPTY_SHARE,
    () => EMPTY_SHARE,
  );
}
type ShareGuest = ShareState["people"][number];
/** A guest the host has yet to admit, to the session or to one more of its links: what the dialog offers Admit for. */
export function isWaitingGuest(guest: ShareGuest): boolean {
  return !guest.admitted || !!guest.pendingLinkIds?.length;
}
/** Someone asked to join a shared session and waits for the host (each link approves people by default, PRO-162). */
export interface JoinRequest {
  sessionId: string;
  person: SharePerson;
}
const joinListeners = new Set<(request: JoinRequest) => void>();
/** Hear each person who starts waiting to be admitted: once per wait, not for every update while they wait. */
export function onJoinRequest(listener: (request: JoinRequest) => void): () => void {
  joinListeners.add(listener);
  return () => joinListeners.delete(listener);
}
function apply(sessionId: string, state: ShareState) {
  const waitedBefore = new Set((states.get(sessionId)?.people ?? []).filter(isWaitingGuest).map((guest) => guest.person.userId));
  states.set(sessionId, state);
  notify();
  for (const guest of state.people) {
    if (!isWaitingGuest(guest) || waitedBefore.has(guest.person.userId)) continue;
    for (const listener of joinListeners) listener({ sessionId, person: guest.person });
  }
}
export async function bootLocalSharing() {
  return (boot ??= listen<{ sessionId: string; state: ShareState }>("session_share_changed", ({ payload }) =>
    apply(payload.sessionId, payload.state),
  ).then(() => undefined));
}
export async function refreshShare(sessionId: string) {
  await bootLocalSharing();
  apply(sessionId, await invoke<ShareState>("session_share_status", { sessionId }));
}
export async function createShare(sessionId: string, settings: ShareSettings, directOnly: boolean) {
  apply(sessionId, await invoke<ShareState>("session_share_create", { sessionId, settings, directOnly }));
}
export async function changeShare(sessionId: string, action: string, params: Record<string, unknown> = {}) {
  apply(sessionId, await invoke<ShareState>("session_share_change", { sessionId, action, params }));
}
/**
 * Copy the session's live share link; with none, open Share to make one, since a link is never made without asking.
 * Signed out there can be none, and Share is where one signs in: a shortcut gets there though the menus leave it out.
 */
export async function copyShareLink(sessionId: string) {
  if (getAccount().status.state !== "signed-in") return openSessionShare(sessionId);
  await refreshShare(sessionId);
  const link = states.get(sessionId)?.links?.find((candidate) => !candidate.revoked && candidate.settings.expiresAt > Date.now());
  if (link) await copyText(link.url);
  else openSessionShare(sessionId);
}
/**
 * A new link's settings (PRO-162): guests read only, and each one waits for the
 * host to admit them. Driving the session, or joining unseen, is for the host
 * to turn on for a link, never what a forwarded link does by default.
 */
/** The most people a link may admit, the host's own cap (MAX_GUESTS in local_sharing.rs). */
export const MAX_SHARE_PEOPLE = 32;

/**
 * The longest a link may last: the host accepts an expiry up to 24 hours out
 * (local_sharing.rs), less a minute for the request to reach it. Sharing ends
 * when TerminalX restarts in any case.
 */
export function longestShareExpiry(now = Date.now()): number {
  return now + 24 * 3_600_000 - 60_000;
}

let defaultGuestsMayApprove = false;

/** Update the default for "Guests may approve permissions" from Settings → Devices (PRO-303). */
export function setDefaultGuestsMayApprove(enabled: boolean): void {
  defaultGuestsMayApprove = enabled;
}

export function defaultShareSettings(): ShareSettings {
  return {
    audience: "anyone",
    role: "viewer",
    people: [],
    expiresAt: longestShareExpiry(),
    approveEachPerson: true,
    canApprove: defaultGuestsMayApprove,
    maximumPeople: MAX_SHARE_PEOPLE,
    singleUse: false,
  };
}
