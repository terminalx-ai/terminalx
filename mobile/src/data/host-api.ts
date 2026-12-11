import * as Crypto from "expo-crypto";
import type { ModelInfo } from "@terminalx/portable/agentSettings";
import type { ContinuationContext } from "@terminalx/portable/continuation";
import { mergeAgentEvents, type AgentEvent, type HeldQueue } from "@terminalx/portable/events";
import { isAgentEvent, isSyncCursor, type SyncCursor } from "./transcript-cache";
import type { HostConnection } from "../transport/connection";
import { recordStartedSessionOn } from "../notifications/store";
import { HostRefusal } from "./host-refusal";
import { readAnswer, readHome, readOverview, type BotAnswerResult, type BotHome, type BotsOverview } from "./bots";


/** A computer's answer to `host.describe`. */
export type HostDescription = { name: string | null; hasWindow: boolean | null; platform: string | null };
/** The paired device's authorization scope reported by `status.get` (`src-tauri/src/pairing/model.rs`). */
export type DeviceScope = "driver" | "viewer" | "session";
/** Answer to `status.get` (`src-tauri/src/phone/mod.rs`). */
export interface HostStatus {
  protocolVersion: number;
  product: string;
  deviceScope: DeviceScope;
}
export type SessionStatus = "idle" | "in_progress" | "completed" | "waiting";
export interface SessionSummary {
  rowStatus?: import("@terminalx/portable/sessionStatus").SessionStatusInput;
  manualStatus?: import("@terminalx/portable/manualStatus").ManualStatus | null;
  id: string;
  /** `quick`: a quick chat, filed under "Quick chats" rather than a project. */
  kind?: "quick" | "project";
  /**
   * What the Mac's project list names the row by: the branch, by its label when
   * the reader gave one; `null` when the branch is only a drawn worktree name,
   * so the title stands instead. Absent from older Macs.
   */
  branch?: string | null;
  title: string;
  project: string;
  worktree: string;
  modified: string;
  lastPrompt?: string;
  lastReply?: string;
  issueRef?: string;
  /** Pinned on the Mac (#1403): listed in the phone's Pinned section. Absent from older Macs: not pinned. */
  pinned?: boolean;
  /**
   * Where the Mac's Pinned group places it, from 0, while the sidebar is in
   * its custom (dragged) order; null or absent otherwise, and from older Macs.
   */
  pinnedRank?: number | null;
  tabs: {
    id: string;
    /** The tab's own title: the reader's, else the first words of its first request. */
    title?: string | null;
    /**
     * The name made for the tab once its conversation has one: a lone tab's
     * session title, else the ticket it names or the title its agent gave it.
     * Absent while nothing has been made, for a tab the reader named, and
     * from older Macs; `title` stands then.
     */
    generatedTitle?: string | null;
    harness: string;
    status: SessionStatus;
    markedUnread?: boolean;
    /** When the tab was last active (RFC 3339); absent from older Macs. */
    modified?: string;
  }[];
}

/** A note promoted to a tab's agent: the `seq` of the user message it became (#541). */
export interface NotePromotion { tabId: string; seq: number }
export interface ChatNote { id: string; body: string; createdAt: number; author: { userId: string; displayName?: string }; promotedTo?: NotePromotion[] }
export type PostNoteResult = { sent: true; note: ChatNote } | { sent: false; message: string };
/** Maximum notes accepted in a single `chat.promoteToAgent` call (`src-tauri/src/phone/rpc.rs`). */
export const MAX_PROMOTE_NOTES = 20;
export type PromoteNotesResult =
  | { sent: true; queued: boolean }
  | { sent: false; message: string; code?: string };
/** `code`: the Mac's refusal code, when it refused (for the connection log). */
export interface QueuedMessage { id: string; text: string }
export interface MessageQueue { seq: number; held: HeldQueue; phone: QueuedMessage[] }
export type SendResult = { sent: true; queued: boolean } | { sent: false; message: string; code?: string };
export interface AttachmentInput { mediaType: string; data: string; name?: string }
/**
 * What the Mac understands beyond the first protocol. `sendIds`: sends and notes take a `clientMessageId` (#675).
 * `sessionControls`: stop, interrupt, recovery, settings and continuing in a new tab, as on the desktop.
 * `sessionCreate`: it starts sessions as its new-session view does. `macSettings`: it shows and changes its settings.
 * `terminal`: `terminal.open`, and terminal output that says the pane's size, which the terminal view needs.
 * `closeTab`: `session.closeTab` closes a tab as the desktop's tab strip does.
 * `promptImages`: `session.image` hands over an image a prompt carried, from the session's attachments.
 * `questions`: `questions.respond` answers an agent's question; without it the question is shown, and answered on the Mac (#979).
 * `bots`: the `bots.*` methods and `bot_question` notices (PRO-479). Named only while the Mac's Bots setting is on:
 * without it, nothing of the bots shows on the phone.
 * `pin`: `sessions.pin`, `cloud.pins` and `cloud.pin` read and set the Mac's pinned sessions and cloud projects (#1403).
 * Without it the Pinned section still shows what the Mac pinned, with no Pin or Unpin and no cloud rows.
 */
export interface HostFeatures { messageQueue?: number; promptImages?: number; transcript?: number; conditionalLists?: number; sendIds?: number; sessionControls?: number; sessionCreate?: number; macSettings?: number; terminal?: number; closeTab?: number; layeredConfiguration?: number; questions?: number; prefetch?: number; prefetchOpen?: number; prefetchTargets?: number; bots?: number; pin?: number }
/** A terminal observation: retained output first, then live output, and the pane's size when it changes; `error` when the Mac refused or ended it. */
export interface TerminalPacket { type: string; chunk?: string; serialized?: string; cols?: number; rows?: number; message?: string }
/** What a tab runs, and what it was asked to switch to and has not yet: the desktop's pickers read the same. */
export interface TabControls {
  harness: string;
  model: string;
  effort?: string | null;
  permissionMode: string;
  requestedModel?: string | null;
  requestedEffort?: string | null;
  requestedPermissionMode?: string | null;
  status: SessionStatus;
  /** `experimentalCodexStdio`: native Codex (#644), with no terminal until it moves there. Absent from an older Mac. */
  transport?: string;
}
/** The agent and settings a new tab starts with. */
export interface NewTabSettings { harness: string; model: string; effort?: string | null; permissionMode?: string | null }
export type ControlResult = { done: true } | { done: false; message: string; code?: string };
/** "Continue in new session": the tab exists once `started`, whether or not the handoff was confirmed. */
export type ContinueResult = { started: true; tabId: string; delivered: boolean; inInput: boolean; message?: string } | { started: false; message: string; code?: string };

export type MobileProjectIcon =
  | { kind: "icon"; id: string }
  | { kind: "emoji"; value: string }
  | { kind: "github"; owner: string };

/** A project on the Mac, named by an id that is not its path. */
export interface NewSessionProject {
  id: string;
  name: string;
  git: boolean;
  lastUsed: boolean;
  repositorySettings?: { filesToCopy: string[] };
  icon?: MobileProjectIcon;
  color?: string;
  mascot?: string;
  logoDataUrl?: string;
}
export interface NewSessionModel { id: string; label: string; isDefault: boolean; efforts: string[]; defaultEffort?: string | null }
/** One of an agent's accounts on the Mac (#980): its id, label and agent, never a token. */
export interface NewSessionAccount { id: string; label: string; agent: string }
export interface NewSessionAgent {
  id: string; name: string; available: boolean; installHint: string; effort: boolean; permissionModes: boolean; models: NewSessionModel[];
  /** Only when the agent has more than one account on the Mac: the person chooses one. */
  accounts?: NewSessionAccount[];
  /** The agent's default account; with `accounts` only. */
  defaultAccount?: string;
  /** Project id → that project's default account; with `accounts` only. */
  projectDefaults?: Record<string, string>;
}
/** What the Mac's new-session view lets a person choose. */
export interface NewSessionOptions { projects: NewSessionProject[]; agents: NewSessionAgent[]; modes: { id: string; label: string }[]; defaultMode: string; nativeCodex: boolean }
export interface NewSessionRequest {
  /** A quick chat, or a project's session: in a new worktree, or on its checkout. */
  where: { quick: true } | { projectId: string; useWorktree: boolean };
  agent: string;
  model: string;
  effort?: string | null;
  mode?: string | null;
  /** The agent account it starts on (#980), one the options listed. Absent: the project's default, then the agent's. */
  account?: string | null;
  title?: string;
  text: string;
  attachments?: AttachmentInput[];
}
/** A session the Mac started. `sendError`: its first message was not sent, and the session is there to retry in. */
export type NewSessionResult =
  | { created: true; sessionId: string; tabId: string; title: string; native: boolean; queued?: boolean; sendError?: string }
  | { created: false; message: string };
/** This Mac's settings a phone shows and may change. */
export interface MacSettings { nativeCodex: boolean }

export class HostApi {
  private readonly clientId = `mobile-${Crypto.randomUUID()}`;

  private capabilities?: Promise<HostFeatures>;
  private cachedStatus?: Promise<HostStatus | null>;
  private featureListeners = new Set<() => void>();
  private botListeners = new Set<() => void>();
  private settingsListeners = new Set<() => void>();
  private notesListeners = new Set<(sessionId: string) => void>();
  private lists = new Map<string, { version: string; value: unknown }>();
  private pendingLists = new Map<string, Promise<{ value: unknown; notModified: boolean }>>();
  private cachedSummaries: { source: unknown; value: SessionSummary[] } | null = null;

  constructor(private readonly connection: HostConnection) {
    // What the Mac offers comes from its background runtime, which an update
    // replaces while the phone stays connected (#730).
    connection.onEvent((event) => {
      if (event.method === "sync.capabilitiesChanged") this.featuresChanged();
      if (event.method === "bots.changed") for (const listener of [...this.botListeners]) listener();
      if (event.method === "settings.changed") for (const listener of this.settingsListeners) listener();
      if (event.method === "chat.changed") {
        const worktreeId = (event.params as { worktreeId?: unknown } | null)?.worktreeId;
        if (typeof worktreeId === "string" && worktreeId.length > 0) {
          for (const listener of [...this.notesListeners]) listener(worktreeId);
        }
      }
    });
  }

  onNotesChanged(listener: (sessionId: string) => void): () => void {
    this.notesListeners.add(listener);
    return () => { this.notesListeners.delete(listener); };
  }

  onSettingsChanged(listener: () => void): () => void {
    this.settingsListeners.add(listener);
    return () => { this.settingsListeners.delete(listener); };
  }

  resetConnection(hostChanged = false): void {
    if (hostChanged) { this.lists = new Map(); this.pendingLists = new Map(); this.cachedSummaries = null; }
    this.featuresChanged();
  }

  /**
   * Called whenever what the Mac offers may have changed: on each new
   * connection, and when the Mac says its runtime changed (#730). Read
   * `features()` again then: a feature it no longer names is hidden, and
   * one it now names is offered, without restarting the app.
   */
  onFeaturesChanged(listener: () => void): () => void {
    this.featureListeners.add(listener);
    return () => { this.featureListeners.delete(listener); };
  }

  private featuresChanged(): void {
    this.capabilities = undefined;
    this.cachedStatus = undefined;
    for (const listener of [...this.featureListeners]) listener();
  }

  /**
   * Protocol identity and paired device scope (`status.get`).
   * Cached per connection and cleared whenever the connection resets.
   */
  status(): Promise<HostStatus | null> {
    if (this.cachedStatus) return this.cachedStatus;
    const pending = this.connection.request<unknown>("status.get")
      .then((result) => (result.ok ? readHostStatus(result.value) : null))
      .catch((cause) => {
        if (this.cachedStatus === pending) this.cachedStatus = undefined;
        throw cause;
      });
    this.cachedStatus = pending;
    return pending;
  }

  /** Paired device scope (`"driver"`, `"viewer"`, or `"session"`), or `null` if unavailable. */
  async deviceScope(): Promise<DeviceScope | null> {
    return (await this.status())?.deviceScope ?? null;
  }

  /** Whether this paired phone has Driver authority for mutating RPCs (`git.stage`, `git.unstage`, `git.commit`, `chat.promoteToAgent`). */
  async canDrive(): Promise<boolean> {
    return (await this.deviceScope()) === "driver";
  }

  /** The path requests go over right now; null while disconnected. */
  transport(): "direct" | "relay" | null {
    return this.connection.transport();
  }

  /** Whether the Mac reassembles fragments, which also means it sizes transcript pages to the connection (#669). */
  reassemblesFragments(): Promise<boolean> {
    return this.connection.reassemblesFragments();
  }

  features(): Promise<HostFeatures> {
    if (this.capabilities) return this.capabilities;
    const pending = this.connection.request<HostFeatures>("sync.capabilities")
      .then((result) => result.ok ? result.value : {})
      .catch((cause) => { if (this.capabilities === pending) this.capabilities = undefined; throw cause; });
    this.capabilities = pending;
    return pending;
  }

  private async listWithStatus(method: string, params: Record<string, unknown> = {}): Promise<{ value: unknown; notModified: boolean }> {
    const key = JSON.stringify([method, params]);
    const pending = this.pendingLists.get(key);
    if (pending) return pending;
    const cache = this.lists;
    const requests = this.pendingLists;
    const task = (async (): Promise<{ value: unknown; notModified: boolean }> => {
      const supported = (await this.features()).conditionalLists === 1;
      if (cache !== this.lists) return { value: null, notModified: false };
      const previous = cache.get(key);
      const result = await this.connection.request<Record<string, unknown>>(method, supported && previous ? { ...params, version: previous.version } : params);
      if (!result.ok) return { value: null, notModified: false };
      if (result.value.notModified === true) return { value: previous?.value ?? null, notModified: true };
      if (supported && typeof result.value.version === "string") cache.set(key, { version: result.value.version, value: result.value });
      return { value: result.value, notModified: false };
    })();
    requests.set(key, task);
    try { return await task; } finally { requests.delete(key); }
  }

  private async list(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    return (await this.listWithStatus(method, params)).value;
  }

  /**
   * The version the last `method` list read carried, so it can be kept
   * across launches (#1283); null when there is none.
   */
  listVersion(method: string, params: Record<string, unknown> = {}): string | null {
    return this.lists.get(JSON.stringify([method, params]))?.version ?? null;
  }

  /**
   * A list kept from an earlier launch, with the version it was read at:
   * the first read after a launch asks for it only if it changed (#1283).
   * A list already read on this connection is not replaced.
   */
  rememberList(method: string, params: Record<string, unknown>, version: string, value: Record<string, unknown>): void {
    const key = JSON.stringify([method, params]);
    if (!this.lists.has(key)) {
      const stored = { ...value, version };
      this.lists.set(key, { version, value: stored });
      if (method === "sessions.summaries" && Array.isArray(value.sessions) && value.sessions.every(isSessionSummary)) {
        this.cachedSummaries = { source: stored, value: value.sessions };
      }
    }
  }

  async syncTranscript(sessionId: string, tabId: string, cursor?: SyncCursor): Promise<SyncPage> {
    const result = await this.connection.request<unknown>("session.sync", { sessionId, tabId, ...(cursor ? { cursor } : {}) });
    if (!result.ok) throw new Error(result.refusal.message);
    return checkSyncPage(result.value, sessionId, tabId, cursor);
  }

  /**
   * Asks the Mac to send the newest part of its most recently active
   * conversations (#1283), from `known` where the phone keeps them; or, with
   * `enabled` false, to stop. Only to a Mac that names `prefetch`. False when
   * it was not asked or did not start. `open` names the conversations on
   * screen, which read for themselves, to a Mac that names `prefetchOpen`
   * (#1337): it sends none of them, so no page is sent only to be dropped.
   * It is named even when empty: the Mac then takes it as the whole list,
   * not a guess from what was read a moment ago (#1381).
   */
  async prefetch(enabled: boolean, known: { sessionId: string; tabId: string; cursor: SyncCursor }[] = [], open: { sessionId: string; tabId: string }[] = []): Promise<boolean> {
    const features = await this.features();
    if (features.prefetch !== 1) return false;
    const named = enabled ? { known, ...(features.prefetchOpen === 1 ? { open } : {}) } : {};
    const result = await this.connection.request<{ enabled?: unknown }>("sync.prefetch", { enabled, ...named });
    return result.ok && result.value?.enabled === true;
  }

  /**
   * The conversations a prefetch started now would send (#1339), so the
   * phone names its checkpoints for those, among more it keeps than it can
   * name. Empty from a Mac that does not name `prefetchTargets`, or when the
   * Mac could not say: the prefetch then goes ahead from the newest saved.
   */
  async prefetchTargets(): Promise<{ sessionId: string; tabId: string }[]> {
    const features = await this.features();
    if (features.prefetchTargets !== 1) return [];
    const result = await this.connection.request<{ targets?: unknown }>("sync.prefetchTargets", {});
    const targets = result.ok ? result.value?.targets : undefined;
    if (!Array.isArray(targets)) return [];
    return targets.filter((target): target is { sessionId: string; tabId: string } =>
      typeof target?.sessionId === "string" && typeof target.tabId === "string").map(({ sessionId, tabId }) => ({ sessionId, tabId }));
  }

  /** Each conversation a prefetch sends, as the page `session.sync` would have read from `after` (#1283). */
  onPrefetched(listener: (prefetched: Prefetched) => void): () => void {
    return this.connection.onEvent((event) => {
      if (event.method !== "session.prefetch") return;
      const params = event.params as { sessionId?: unknown; tabId?: unknown; after?: unknown; page?: unknown } | null;
      if (typeof params?.sessionId !== "string" || typeof params.tabId !== "string" || (params.after != null && !isSyncCursor(params.after))) return;
      const after = params.after == null ? undefined : params.after as SyncCursor;
      try {
        const page = checkSyncPage(params.page, params.sessionId, params.tabId, after);
        if (!page.deleted) listener({ sessionId: params.sessionId, tabId: params.tabId, after, page });
      } catch { /* Not a page the phone can keep: the conversation reads for itself when it opens. */ }
    });
  }

  /** What the computer calls itself (PRO-87). Null from a desktop that predates the question, or when it has no name to give. */
  async describe(): Promise<string | null> {
    return (await this.describeHost())?.name ?? null;
  }

  /**
   * What the computer says of itself: its name (PRO-87), and since PRO-359
   * whether a TerminalX window runs there and its OS. A machine with no
   * window is a headless server. Null when it would not answer; a field an
   * older computer does not send is null.
   */
  async describeHost(): Promise<HostDescription | null> {
    const result = await this.connection.request<unknown>("host.describe");
    if (!result.ok) return null;
    const value = result.value as { name?: unknown; hasWindow?: unknown; platform?: unknown } | null;
    return {
      name: typeof value?.name === "string" ? value.name : null,
      hasWindow: typeof value?.hasWindow === "boolean" ? value.hasWindow : null,
      platform: typeof value?.platform === "string" && /^[a-z0-9_-]{1,32}$/.test(value.platform) ? value.platform : null,
    };
  }

  /** Ask the computer to drop this phone from its paired devices. Best effort: true only when it said it did. */
  async forgetPairing(): Promise<boolean> {
    const result = await this.connection.request<unknown>("pairing.forget");
    return result.ok && (result.value as { forgotten?: unknown } | null)?.forgotten === true;
  }

  private parseSummaries(value: unknown): SessionSummary[] | null {
    if (!value || typeof value !== "object") return null;
    if (this.cachedSummaries && this.cachedSummaries.source === value) return this.cachedSummaries.value;
    const raw = (value as { sessions?: unknown }).sessions;
    if (!Array.isArray(raw)) return null;
    const parsed = raw.filter(isSessionSummary);
    this.cachedSummaries = { source: value, value: parsed };
    return parsed;
  }

  async summaries(): Promise<SessionSummary[] | null> {
    return this.parseSummaries(await this.list("sessions.summaries"));
  }

  /** Like `summaries()`, plus whether the host answered `{ notModified: true }`. */
  async summariesWithStatus(): Promise<{ notModified: true; sessions: SessionSummary[] | null } | { notModified: false; sessions: SessionSummary[] | null }> {
    const { value, notModified } = await this.listWithStatus("sessions.summaries");
    return { notModified, sessions: this.parseSummaries(value) };
  }

  async tail(sessionId: string, tabId: string, before?: number): Promise<{ events: AgentEvent[]; hasMore: boolean }> {
    // Load the newest turns first and page backwards. Older Macs do not bound
    // transcript bytes, so asking for many tool-heavy turns can close the
    // socket: one turn at a time from those. A Mac that reassembles fragments
    // holds each page to what the connection carries (#669), so it is asked
    // for several turns a page (#1283).
    const limit = await this.reassemblesFragments().catch(() => false) ? EARLIER_TURNS : 1;
    const result = await this.connection.request<unknown>("session.tail", { sessionId, tabId, ...(before === undefined ? {} : { before }), limit });
    if (!result.ok) throw new Error(result.refusal.message);
    const value = result.value as { events?: unknown; hasMore?: unknown };
    if (!Array.isArray(value?.events) || !value.events.every(isAgentEvent) || typeof value.hasMore !== "boolean" || (value.hasMore && !value.events.length)) {
      throw new Error("The computer returned an invalid transcript page. Try loading it again.");
    }
    return { events: value.events, hasMore: value.hasMore };
  }

  async messageQueue(sessionId: string, tabId: string): Promise<MessageQueue> {
    const result = await this.connection.request<MessageQueue>("session.messageQueue", { sessionId, tabId });
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    return result.value;
  }

  async markRead(sessionId: string, tabId: string): Promise<void> {
    const result = await this.connection.request("session.markRead", { sessionId, tabId });
    if (!result.ok) throw new Error(result.refusal.message);
  }

  subscribeSession(tabId: string, listener: (event: AgentEvent) => void, ready?: () => void): () => void {
    return this.connection.subscribe("session.subscribe", { tabId }, (result) => {
      if (result && typeof result === "object" && "subscriptionId" in result) ready?.();
      const event = result && typeof result === "object" && "event" in result ? (result as { event?: unknown }).event : result;
      if (isAgentEvent(event) && event.tabId === tabId) listener(event);
    });
  }

  async listNotes(sessionId: string): Promise<ChatNote[]> {
    const value = await this.list("chat.list", { worktreeId: sessionId, limit: 100 }) as { messages?: unknown } | null;
    const messages = value?.messages;
    return Array.isArray(messages) ? messages.flatMap(readNote).sort((left, right) => left.createdAt - right.createdAt) : [];
  }

  /**
   * `messageId` names the draft (#675): sending it again after a lost reply
   * gets the Mac's first reply instead of a second note or prompt. An older
   * Mac refuses the field, so it is sent only to one that reports `sendIds`.
   */
  async postNote(sessionId: string, text: string, messageId?: string): Promise<PostNoteResult> {
    const result = await this.connection.request<{ status?: unknown; message?: unknown }>("chat.post", { worktreeId: sessionId, body: text, ...await this.messageId(messageId) });
    if (!result.ok) return { sent: false, message: result.refusal.message };
    if (result.value.status === "sent" && isChatNote(result.value.message)) return { sent: true, note: result.value.message };
    return { sent: false, message: "The host did not add this note." };
  }

  /**
   * Promote 1–20 session notes to a tab's agent (`chat.promoteToAgent`, driver-only).
   * Wire shape: `{ worktreeId, tabId, messageIds, attachments? }` -> `{ status: "sent", queued: boolean }`.
   */
  async promoteNotes(
    sessionId: string,
    tabId: string,
    messageIds: string[],
    attachments: AttachmentInput[] = [],
  ): Promise<PromoteNotesResult> {
    if (messageIds.length === 0) {
      return { sent: false, message: "Select at least one note to promote.", code: "invalid_params" };
    }
    if (messageIds.length > MAX_PROMOTE_NOTES) {
      return { sent: false, message: `You can promote at most ${MAX_PROMOTE_NOTES} notes at a time.`, code: "invalid_params" };
    }
    if (new Set(messageIds).size !== messageIds.length) {
      return { sent: false, message: "Promotion selection contains duplicate notes.", code: "invalid_params" };
    }
    const result = await this.connection.request<{ status?: unknown; queued?: unknown }>("chat.promoteToAgent", {
      worktreeId: sessionId,
      tabId,
      messageIds,
      ...(attachments.length ? { attachments } : {}),
    });
    if (!result.ok) return { sent: false, message: result.refusal.message, code: result.refusal.code };
    if (result.value?.status === "sent" && typeof result.value.queued === "boolean") {
      return { sent: true, queued: result.value.queued };
    }
    return { sent: false, message: "The host did not promote these notes." };
  }

  /** `messageId`: as for `postNote`. */
  async sendSession(tabId: string, text: string, attachments: AttachmentInput[] = [], messageId?: string): Promise<SendResult> {
    const result = await this.connection.request<{ status?: unknown; queued?: unknown }>("session.send", {
      tabId,
      text,
      ...(attachments.length ? { attachments } : {}),
      ...await this.messageId(messageId),
    });
    if (!result.ok) return { sent: false, message: result.refusal.message, code: result.refusal.code };
    if (result.value.status === "sent" && typeof result.value.queued === "boolean") return { sent: true, queued: result.value.queued };
    return { sent: false, message: "The host did not send this message to the agent." };
  }

  /** Waits for the connection while the phone reconnects (`RESUME_REQUEST_WAIT_MS` unless said); true once it is up (#1290). */
  awaitConnected(milliseconds?: number): Promise<boolean> {
    return this.connection.awaitConnected(milliseconds);
  }

  private async messageId(messageId: string | undefined): Promise<{ clientMessageId?: string }> {
    if (!messageId) return {};
    return (await this.features()).sendIds === 1 ? { clientMessageId: messageId } : {};
  }

  /** Whether this Mac pins and unpins from the phone, and says which cloud projects it pinned (`pin`, #1403). */
  async pins(): Promise<boolean> {
    return (await this.features()).pin === 1;
  }

  /** Pin or unpin a session as the Mac's sidebar does; the list moves once the Mac has confirmed it (`pin`). */
  async setPinned(sessionId: string, pinned: boolean): Promise<ControlResult> {
    return this.control("sessions.pin", { sessionId, pinned });
  }

  /**
   * The cloud projects the Mac pinned, by organization, each by its
   * repository identity (`pin`). Empty from a Mac that does not name `pin`;
   * null when the Mac would not say, so what was shown stays.
   */
  async cloudPins(): Promise<Record<string, string[]> | null> {
    if (!await this.pins()) return {};
    const result = await this.connection.request<{ orgs?: unknown }>("cloud.pins", {});
    if (!result.ok) return null;
    return readCloudPins(result.value?.orgs);
  }

  /** Pin or unpin a cloud project on the Mac, as its sidebar's "Pin project" does (`pin`). */
  async setCloudPinned(orgId: string, identity: string, pinned: boolean): Promise<ControlResult> {
    return this.control("cloud.pin", { orgId, identity, pinned });
  }

  /** Whether this Mac takes the session controls; an older one offers sending and answering only. */
  async sessionControls(): Promise<boolean> {
    return (await this.features()).sessionControls === 1;
  }

  async tabControls(sessionId: string, tabId: string): Promise<TabControls | null> {
    const result = await this.connection.request<TabControls>("session.tab", { sessionId, tabId });
    return result.ok && typeof result.value?.harness === "string" ? result.value : null;
  }

  /** The Mac's models, as its own pickers list them; `refresh` asks the agents again. */
  async models(refresh = false): Promise<ModelInfo[]> {
    const result = await this.connection.request<ModelInfo[]>("models.list", refresh ? { refresh } : {});
    return result.ok && Array.isArray(result.value) ? result.value.filter((model) => typeof model?.id === "string" && typeof model.harness === "string") : [];
  }

  async stop(sessionId: string, tabId: string): Promise<ControlResult> {
    return this.control("session.stop", { sessionId, tabId });
  }

  /** Escape, as the agent takes it: the running turn ends and the agent stays. */
  /** An image a prompt in this session carried, as a data URI; the message says why the Mac would not send it (`promptImages`). */
  async promptImage(sessionId: string, tabId: string, path: string): Promise<{ uri: string } | { error: string }> {
    const result = await this.connection.request<{ mediaType?: unknown; data?: unknown }>("session.image", { sessionId, tabId, path });
    if (!result.ok) return { error: result.refusal.message };
    const { mediaType, data } = result.value ?? {};
    return typeof mediaType === "string" && typeof data === "string" ? { uri: `data:${mediaType};base64,${data}` } : { error: "The computer sent no image." };
  }

  /** Closes a tab as the desktop's tab strip does: its agent stops, its history stays on the Mac (`closeTab`). */
  async closeTab(sessionId: string, tabId: string): Promise<ControlResult> {
    return this.control("session.closeTab", { sessionId, tabId });
  }

  async interrupt(sessionId: string, tabId: string): Promise<ControlResult> {
    return this.control("session.interrupt", { sessionId, tabId });
  }

  async setModel(sessionId: string, tabId: string, model: string): Promise<ControlResult> {
    return this.control("session.setModel", { sessionId, tabId, model });
  }

  /** `null`: the agent's own default effort. */
  async setEffort(sessionId: string, tabId: string, effort: string | null): Promise<ControlResult> {
    return this.control("session.setEffort", { sessionId, tabId, effort });
  }

  async setMode(sessionId: string, tabId: string, mode: string): Promise<ControlResult> {
    return this.control("session.setMode", { sessionId, tabId, mode });
  }

  /** "Resend last prompt": the prompt the agent never received, as it was sent. */
  async resendUnsent(sessionId: string, tabId: string): Promise<SendResult> {
    const result = await this.connection.request<{ queued?: unknown }>("session.resendUnsent", { sessionId, tabId });
    if (!result.ok) return { sent: false, message: result.refusal.message, code: result.refusal.code };
    return typeof result.value?.queued === "boolean" ? { sent: true, queued: result.value.queued } : { sent: false, message: "The host did not send the prompt again." };
  }

  async prepareContinuation(sessionId: string, tabId: string): Promise<ContinuationContext> {
    const result = await this.connection.request<ContinuationContext>("session.prepareContinuation", { sessionId, tabId });
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    return result.value;
  }

  async continueInNewTab(sessionId: string, tabId: string, tab: NewTabSettings, prompt: string): Promise<ContinueResult> {
    const result = await this.connection.request<{ tab?: { id?: unknown }; delivered?: unknown; inInput?: unknown; error?: unknown }>("session.continue", { sessionId, tabId, tab, prompt });
    if (!result.ok) return { started: false, message: result.refusal.message, code: result.refusal.code };
    const id = result.value?.tab?.id;
    if (typeof id !== "string") return { started: false, message: "The host did not open the new conversation." };
    return { started: true, tabId: id, delivered: result.value.delivered === true, inInput: result.value.inInput === true, ...(typeof result.value.error === "string" ? { message: result.value.error } : {}) };
  }

  private async control(method: string, params: Record<string, unknown>): Promise<ControlResult> {
    const result = await this.connection.request<unknown>(method, params);
    return result.ok ? { done: true } : { done: false, message: result.refusal.message, code: result.refusal.code };
  }

  async respondPermission(sessionId: string, tabId: string, requestId: string, optionId: string): Promise<{ answered: true } | { answered: false; message: string }> {
    const result = await this.connection.request<{ status?: string }>("permission.respond", { sessionId, tabId, requestId, optionId });
    if (result.ok && result.value.status === "answered") return { answered: true };
    return { answered: false, message: result.ok ? "The host did not answer this request." : result.refusal.message };
  }

  /**
   * Answer an agent's question (#979), in the desktop card's format
   * (`questionAnswers`): each question's text to its answer. `{}` skips it.
   * Only for a Mac that names `questions`. A question the Mac or another
   * device answered first comes back as the Mac's own message.
   */
  async answerQuestions(sessionId: string, tabId: string, requestId: string, answers: Record<string, string>): Promise<{ answered: true } | { answered: false; message: string }> {
    const result = await this.connection.request<{ status?: string }>("questions.respond", { sessionId, tabId, requestId, answers });
    if (result.ok && result.value.status === "answered") return { answered: true };
    return { answered: false, message: result.ok ? "The host did not answer this question." : result.refusal.message };
  }

  /** Start the tab's agent in its terminal, as opening the desktop's terminal view does; a native Codex tab moves there for good. */
  async openTerminal(sessionId: string, tabId: string): Promise<{ opened: true } | { opened: false; message: string }> {
    const result = await this.connection.request("terminal.open", { worktreeId: sessionId, tabId });
    return result.ok ? { opened: true } : { opened: false, message: result.refusal.message };
  }

  subscribeTerminal(sessionId: string, tabId: string, listener: (value: TerminalPacket) => void): () => void {
    return this.connection.subscribe("terminal.subscribe", {
      worktreeId: sessionId,
      tabId,
      attachMode: "observe",
      client: { id: this.clientId, type: "mobile" },
      capabilities: { terminalBinaryStream: 1, mobileInputLeaseOnly: 1, writeUnavailable: 1 },
    }, (result) => {
      if (!result || typeof result !== "object") return;
      const value = result as { type?: unknown; chunk?: unknown; serialized?: unknown; cols?: unknown; rows?: unknown; error?: { message?: unknown } };
      if (typeof value.type !== "string") return;
      if (value.type === "error") { listener({ type: "error", message: typeof value.error?.message === "string" ? value.error.message : "The computer ended the terminal view." }); return; }
      const size = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 1000;
      listener({ type: value.type, ...(typeof value.chunk === "string" ? { chunk: value.chunk } : {}), ...(typeof value.serialized === "string" ? { serialized: value.serialized } : {}),
        ...(size(value.cols) && size(value.rows) ? { cols: value.cols as number, rows: value.rows as number } : {}) });
    });
  }

  /** Type into the tab's terminal; the phone holds the tab's driver lease until it releases it. Refused with the Mac's reason. */
  async queueInput(sessionId: string, tabId: string, text: string): Promise<{ accepted: true } | { accepted: false; message: string }> {
    const result = await this.connection.request("steerLease.queueInput", { worktreeId: sessionId, tabId, text });
    return result.ok ? { accepted: true } : { accepted: false, message: result.refusal.message };
  }

  async releaseInput(sessionId: string, tabId: string): Promise<void> {
    await this.connection.request("steerLease.release", { worktreeId: sessionId, tabId }).catch(() => undefined);
  }

  /** What a new session can be started with; null from a Mac that cannot start one for a phone. */
  async newSessionOptions(): Promise<NewSessionOptions | null> {
    if ((await this.features()).sessionCreate !== 1) return null;
    const result = await this.connection.request<unknown>("sessions.options");
    if (!result.ok) throw new Error(result.refusal.message);
    if (!isNewSessionOptions(result.value)) throw new Error("The computer returned new-session choices this phone cannot read.");
    return result.value;
  }

  /** `messageId` names the draft (#675): starting it again after a lost reply gets the first session, not a second one. */
  async createSession(request: NewSessionRequest, messageId?: string): Promise<NewSessionResult> {
    if ((await this.features()).sessionCreate !== 1) return { created: false, message: "Update TerminalX on this computer to start sessions from your phone." };
    const where = "quick" in request.where ? { quick: true } : { projectId: request.where.projectId, useWorktree: request.where.useWorktree };
    const result = await this.connection.request<Record<string, unknown>>("sessions.create", {
      ...where,
      agent: request.agent,
      model: request.model,
      ...(request.effort ? { effort: request.effort } : {}),
      ...(request.mode ? { mode: request.mode } : {}),
      // Only a chosen account is named: a Mac without accounts refuses a field it does not know.
      ...(request.account ? { account: request.account } : {}),
      ...(request.title?.trim() ? { title: request.title.trim() } : {}),
      text: request.text,
      ...(request.attachments?.length ? { attachments: request.attachments } : {}),
      ...(messageId ? { clientMessageId: messageId } : {}),
    });
    if (!result.ok) return { created: false, message: result.refusal.message };
    const value = result.value;
    if (typeof value.sessionId !== "string" || typeof value.tabId !== "string") return { created: false, message: "The computer did not say which session it started." };
    // A session started here is one of "Sessions I started or follow" for notifications (#990).
    await recordStartedSessionOn(this.connection, value.sessionId).catch(() => undefined);
    const sent = value.sent as { status?: unknown; queued?: unknown } | undefined;
    return {
      created: true,
      sessionId: value.sessionId,
      tabId: value.tabId,
      title: typeof value.title === "string" ? value.title : "New session",
      native: value.native === true,
      ...(sent && typeof sent.queued === "boolean" ? { queued: sent.queued } : {}),
      ...(typeof value.sendError === "string" ? { sendError: value.sendError } : !sent ? { sendError: "The computer did not say whether it sent the first message." } : {}),
    };
  }

  async configuration(projectId?: string): Promise<import("../../../src/types/configuration").Configuration | null> {
    if ((await this.features()).layeredConfiguration !== 1) return null;
    const result = await this.connection.request<import("../../../src/types/configuration").Configuration>("configuration.resolve", { projectId: projectId ?? null });
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    return result.value;
  }

  /** This Mac's settings; null from a Mac that does not offer them to a phone. */
  async macSettings(): Promise<MacSettings | null> {
    if ((await this.features()).macSettings !== 1) return null;
    const result = await this.connection.request<unknown>("mac.settings");
    if (!result.ok) throw new Error(result.refusal.message);
    if (!isMacSettings(result.value)) throw new Error("The computer returned settings this phone cannot read.");
    return result.value;
  }

  /**
   * A bot or a bot's list changed on the Mac (`bots.changed`, PRO-479): read
   * what is on screen again. A Mac without `bots` never sends it.
   */
  onBotsChanged(listener: () => void): () => void {
    this.botListeners.add(listener);
    return () => { this.botListeners.delete(listener); };
  }

  private async bots(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if ((await this.features()).bots !== 1) throw new HostRefusal(BOTS_OFF, "bots_off");
    const result = await this.connection.request<unknown>(method, params);
    if (!result.ok) throw new HostRefusal(result.refusal.message, result.refusal.code);
    return result.value;
  }

  /** The Bots tab: every bot, what needs you across them, and what each is doing. Null from a Mac without `bots`. */
  async botsOverview(): Promise<BotsOverview | null> {
    if ((await this.features()).bots !== 1) return null;
    const overview = readOverview(await this.bots("bots.list"));
    if (!overview) throw new Error("The computer returned bots this phone cannot read.");
    return overview;
  }

  /** A bot's home: its record, list, chats, duties and role. */
  async botHome(botId: string): Promise<BotHome> {
    const home = readHome(await this.bots("bots.home", { id: botId }));
    if (!home) throw new Error("The computer returned a bot this phone cannot read.");
    return home;
  }

  /**
   * Answer a bot's question as its owner, by one of its answers (`answer`, its
   * index on the Mac) or in your own words, to the question shown (`question`,
   * `questionKey`): the Mac records and sends it as the window does. One
   * answered meanwhile, or asked again, comes back as the Mac's refusal.
   */
  async answerBot(botId: string, number: number, reply: { answer: number } | { text: string }, question: string): Promise<BotAnswerResult> {
    const answered = readAnswer(await this.bots("bots.answer", { id: botId, number, ...reply, question }));
    if (!answered) throw new Error("The computer did not say how the answer went.");
    return answered;
  }

  async pauseBot(botId: string): Promise<void> { await this.bots("bots.pause", { id: botId }); }
  async resumeBot(botId: string): Promise<void> { await this.bots("bots.resume", { id: botId }); }
  /** Every bot not already paused is paused now. */
  async pauseAllBots(): Promise<void> { await this.bots("bots.pauseAll"); }

  async setNativeCodex(on: boolean): Promise<MacSettings> {
    const result = await this.connection.request<unknown>("mac.setSettings", { nativeCodex: on });
    if (!result.ok) throw new Error(result.refusal.message);
    if (!isMacSettings(result.value)) throw new Error("The computer returned settings this phone cannot read.");
    return result.value;
  }
}

/** Said when the computer stopped naming `bots`: its Bots setting is off, its system has no Bots yet (Windows), or it is older. */
export const BOTS_OFF = "Bots are off on this computer, or its system does not have them yet. Where it does, turn them on in Settings → Experimental → Bots.";

function isNewSessionOptions(value: unknown): value is NewSessionOptions {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const strings = (item: unknown, ...keys: string[]) => !!item && typeof item === "object" && keys.every((key) => typeof (item as Record<string, unknown>)[key] === "string");
  return Array.isArray(record.projects) && record.projects.every((project) => strings(project, "id", "name") && typeof (project as NewSessionProject).git === "boolean")
    && Array.isArray(record.agents) && record.agents.every((agent) => strings(agent, "id", "name") && typeof (agent as NewSessionAgent).available === "boolean"
      && Array.isArray((agent as NewSessionAgent).models) && (agent as NewSessionAgent).models.every((model) => strings(model, "id", "label") && Array.isArray(model.efforts))
      && accountsReadable(agent as NewSessionAgent, strings))
    && Array.isArray(record.modes) && record.modes.every((mode) => strings(mode, "id", "label"))
    && typeof record.defaultMode === "string" && typeof record.nativeCodex === "boolean";
}

/** An agent's accounts, when listed: ids, labels and agents, a default among them, and project defaults that are ids. */
function accountsReadable(agent: NewSessionAgent, strings: (item: unknown, ...keys: string[]) => boolean): boolean {
  if (agent.accounts === undefined) return true;
  return Array.isArray(agent.accounts) && agent.accounts.every((account) => strings(account, "id", "label", "agent"))
    && (agent.defaultAccount === undefined || typeof agent.defaultAccount === "string")
    && (agent.projectDefaults === undefined || (!!agent.projectDefaults && typeof agent.projectDefaults === "object" && Object.values(agent.projectDefaults).every((id) => typeof id === "string")));
}

function isMacSettings(value: unknown): value is MacSettings {
  return !!value && typeof value === "object" && typeof (value as Record<string, unknown>).nativeCodex === "boolean";
}

export function mergeEvents(existing: AgentEvent[], incoming: AgentEvent[]): AgentEvent[] {
  return mergeAgentEvents(existing, incoming);
}

export type SyncPage = { deleted: true } | { deleted?: false; events: AgentEvent[]; cursor: SyncCursor; reset: boolean; hasMore: boolean; hasEarlier: boolean };
/** A conversation a prefetch sent (#1283): the page `session.sync` would have read from `after`. */
export interface Prefetched { sessionId: string; tabId: string; after?: SyncCursor; page: Exclude<SyncPage, { deleted: true }> }
/** The turns one "Load earlier" asks a Mac that bounds its pages for (#1283). */
export const EARLIER_TURNS = 10;

/** A `session.sync` page for this conversation, contiguous with `cursor`; throws on anything else. */
export function checkSyncPage(value: unknown, sessionId: string, tabId: string, cursor?: SyncCursor): SyncPage {
  const page = value as SyncPage;
  if (page?.deleted === true) return page;
  if (!page || !Array.isArray(page.events) || page.events.length > 500 || !page.events.every((e) => isAgentEvent(e) && e.sessionId === sessionId && e.tabId === tabId) || !isSyncCursor(page.cursor) || typeof page.reset !== "boolean" || typeof page.hasMore !== "boolean" || typeof page.hasEarlier !== "boolean") throw new Error("Invalid transcript sync response");
  if (!page.reset && (!cursor || page.cursor.offset !== cursor.offset + page.events.length || (page.hasMore && !page.events.length))) throw new Error("Non-contiguous transcript sync response");
  return page;
}

/** Only lists of names, per organization, are cloud pins; anything else of a reply is left out. */
export function readCloudPins(value: unknown): Record<string, string[]> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const pins: Record<string, string[]> = {};
  for (const [orgId, list] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const names = list.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
    if (names.length) pins[orgId] = names;
  }
  return pins;
}

export function isSessionSummary(value: unknown): value is SessionSummary {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string" && typeof record.title === "string" && typeof record.project === "string" && typeof record.worktree === "string" && typeof record.modified === "string" && Array.isArray(record.tabs) && record.tabs.every(isSummaryTab);
}

function isSummaryTab(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string" && typeof record.harness === "string" && ["idle", "in_progress", "completed", "waiting"].includes(String(record.status));
}

function isChatNote(value: unknown): value is ChatNote {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const author = record.author as Record<string, unknown> | undefined;
  return typeof record.id === "string" && typeof record.body === "string" && typeof record.createdAt === "number" && !!author && typeof author.userId === "string" && (author.displayName === undefined || typeof author.displayName === "string");
}

/** A promotion this phone cannot read only costs the note its de-duplication; the note is still shown. */
function readNote(value: unknown): ChatNote[] {
  if (!isChatNote(value)) return [];
  const { promotedTo, ...note } = value as ChatNote & { promotedTo?: unknown };
  const promotions = Array.isArray(promotedTo) ? promotedTo.filter(isNotePromotion) : [];
  return [promotions.length ? { ...note, promotedTo: promotions } : note];
}

function isNotePromotion(value: unknown): value is NotePromotion {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.tabId === "string" && typeof record.seq === "number";
}

function readHostStatus(value: unknown): HostStatus | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.protocolVersion !== "number"
    || typeof record.product !== "string"
    || (record.deviceScope !== "driver" && record.deviceScope !== "viewer" && record.deviceScope !== "session")
  ) {
    return null;
  }
  return {
    protocolVersion: record.protocolVersion,
    product: record.product,
    deviceScope: record.deviceScope,
  };
}
