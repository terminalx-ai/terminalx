import { BYPASS_MODE } from "@terminalx/portable/agentSettings";
import { mergeAgentEvents, type AgentEvent } from "@terminalx/portable/events";
import { agentPtyId, WorkspaceRpcClient, WorkspaceRpcError, type AgentTabInfo, type PtyAttachment, type PtyHandlers, type PtyInfo, type RuntimeAntigravitySignInStatus, type RuntimeAntigravityStatus, type WorkspaceConnectionState, type WorkspaceYou } from "@terminalx/portable/workspace";
import { collabGranted, WorkspaceCollab, type Participant, type TabLease, type WorkspaceNote } from "@terminalx/portable/workspaceCollab";
import { BYPASS_NOT_FROM_PHONE, isPhoneMode } from "./agent-settings";
import { CloudApiError, type CloudApi, type CloudRole, type CloudWorkspace } from "./api";
import type { CommandKind, CommandScope } from "./crypto";
import { WorkspaceKeys, type SecretStorage } from "./keys";
import { cloudCapabilities, CloudWorkspaceLink, type CloudCapabilities, type CloudLinkOptions, type CloudLinkProblem } from "./link";
import { CloudOutbox, decodedBase64ByteLength, offlineAttachmentSizeGuidance, OutboxError, type OutboxEntry, type OutboxImageRef, type OutboxPayload, type OutboxSizeGuidance } from "./outbox";
import { startAgents, startOffer, type StartAgent, type StartOffer, type TabSettings } from "./start-tab";
import { CloudTranscripts, type BlobStorage } from "./transcripts";

/**
 * One cloud workspace as the phone shows it: its agent tabs and their
 * transcripts, live while the workspace runs and from the encrypted
 * checkpoints while it does not, and the commands this phone sent.
 *
 * Looking never wakes compute. Opening this, reading tabs and reading
 * transcripts make only read requests, and the connection is attempted only
 * while the list says the workspace is running. A stopped workspace is
 * started by one thing: a command the person chose to send after being told
 * it starts the workspace (`allowWake`). That covers a message written
 * earlier and still on the phone too: it is held, not delivered, until the
 * workspace is seen running or the person agrees to start it. The server
 * resumes a workspace for any command it receives, so "seen running" means
 * connected to it, or listed as running by a list read just now. Whether the
 * person may start it is the server's decision (their role), not this file's.
 */

export interface CloudTab {
  tabId: string;
  sessionId: string | null;
  title: string | null;
  status: string;
  /** Where the tab's state comes from right now. */
  source: "live" | "checkpoint";
  pendingPermissions: unknown[];
  followUps: AgentTabInfo["followUps"];
  events: AgentEvent[];
  /** The checkpoint holds only the end of a long transcript. */
  truncated: boolean;
  /** A checkpoint exists but this phone holds no key for it. */
  noKey: boolean;
  /**
   * Its live feed has caught up from the runtime's own history over a
   * connection that is still up (#644): a compaction it shows running is
   * running. False from when the connection drops, or the tab is no longer
   * looked at, until a feed's replay is in again; a checkpoint never makes it so.
   */
  continuous: boolean;
  /**
   * The runtime no longer has it (closed elsewhere), but this phone holds a
   * message for it that did not reach it: the tab stays, with that message,
   * until the person lets the message go (`dismiss`). Nothing streams.
   */
  gone: boolean;
  /** What its agent runs, as the runtime last listed it; null until then. */
  settings: TabSettings | null;
}

/** What a conversation started from the phone became (`session.create`, PRO-546). */
export interface StartedConversation {
  sessionId: string;
  tabId: string;
  /** The conversation and its agent exist, but its first message may not have reached the agent. */
  promptNotSent: boolean;
}

/** Who else is here, who drives each tab, and the notes people left (`collab/1`, docs/CLOUD-SHARING.md). */
export interface CloudCollabSnapshot {
  /** False while not connected or on a runtime without `collab/1`: presence, notes and leases stay hidden. */
  available: boolean;
  /** This person's id as the runtime knows it; null until it said. */
  userId: string | null;
  participants: Participant[];
  /** The driver lease of each tab that has one. */
  leases: Record<string, TabLease>;
  /** Notes per tab, oldest first; a tab is absent until its notes were read. */
  notes: Record<string, WorkspaceNote[]>;
}

export interface CloudWorkspaceSnapshot {
  connection: WorkspaceConnectionState;
  collab: CloudCollabSnapshot;
  problem: CloudLinkProblem;
  /** This person's role: the runtime's word while connected, else the list's. */
  role: CloudRole | null;
  /** Connected, but the runtime has no member list yet (just restarted): it serves this phone nothing until it has (#475). */
  checkingAccess: boolean;
  canApprove: boolean;
  /** Whether this phone can seal a command and open a transcript. */
  hasKey: boolean;
  /** Whether Stop can interrupt (#427): a live connection to a runtime that granted `session/3`. Otherwise Stop is the mailbox `stop`. */
  interrupts: boolean;
  /** Whether the connected runtime granted terminal support (`pty/1`, PRO-632). */
  hasTerminal: boolean;
  /** Whether the connected runtime granted cloud desktop streaming (`cloud-desktop/1`). */
  hasDesktop: boolean;
  /** Negotiated workspace capabilities granted by the live runtime (`fs/1`, `git/1`, `pty/1`, `cloud-desktop/1`, `session/4`, `composer/3`, PRO-626/PRO-632). */
  capabilities: CloudCapabilities;
  /**
   * Whether this phone may start a conversation or add an agent tab here
   * now (`start-tab.ts`); null while not connected, or while the runtime
   * does not know yet who may.
   */
  startOffer: StartOffer | null;
  tabs: CloudTab[];
  outbox: OutboxEntry[];
  /** The last thing that went wrong while reading, as a code. */
  error: string | null;
}

export type CloudSendErrorCode =
  | "read-only"
  | "would-wake"
  | "cannot-approve"
  | "unavailable"
  | "needs-attention"
  | "bypass-not-allowed"
  | "attachment-too-large"
  | "attachment-invalid"
  | "too-many-attachments";

export class CloudSendError extends Error {
  constructor(readonly code: CloudSendErrorCode, message?: string) {
    super(message ?? code);
    this.name = "CloudSendError";
  }
}

/** Allowed prompt image MIME types (`src-tauri/src/cloud_agents/attachments.rs`). */
export const CLOUD_ALLOWED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;
/** Maximum decoded bytes per prompt image (5 MiB, matching runtime `MAX_IMAGE_BYTES`). */
export const CLOUD_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Maximum prompt images per message (matching runtime `MAX_IMAGES`). */
export const CLOUD_MAX_IMAGES = 8;
/** One upload chunk in base64 characters (384 KiB raw, matching `PART_BYTES`). */
export const CLOUD_IMAGE_PART_CHARS = 512 * 1024;

export interface CloudImageAttachment {
  /** Optional stable id (8-128 `[A-Za-z0-9_-]`) so retries reuse the same upload on the runtime. */
  id?: string;
  /** Base64-encoded image bytes. */
  data: string;
  mediaType: string;
  name?: string;
}

/** Terminal target: a raw `ptyId` (shell or `tab:<tabId>`) or an agent tab reference `{ tabId }`. */
export type CloudTerminalTarget = string | { tabId: string };

const ATTACHMENT_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;

/** Validate prompt images before uploading or sending. Throws `CloudSendError` on violation. */
export function validateCloudImages(images: readonly CloudImageAttachment[]): void {
  if (images.length > CLOUD_MAX_IMAGES) {
    throw new CloudSendError("too-many-attachments", `You can attach at most ${CLOUD_MAX_IMAGES} images per message.`);
  }
  for (const image of images) {
    if (!(CLOUD_ALLOWED_IMAGE_TYPES as readonly string[]).includes(image.mediaType)) {
      throw new CloudSendError("attachment-invalid", `${image.name ?? "Image"} must be PNG, JPEG, GIF, or WebP.`);
    }
    const bytes = decodedBase64ByteLength(image.data);
    if (bytes <= 0) {
      throw new CloudSendError("attachment-invalid", `${image.name ?? "Image"} is empty.`);
    }
    if (bytes > CLOUD_MAX_IMAGE_BYTES) {
      const maxMb = Math.floor(CLOUD_MAX_IMAGE_BYTES / (1024 * 1024));
      throw new CloudSendError("attachment-too-large", `${image.name ?? "Image"} exceeds the ${maxMb} MB image limit.`);
    }
  }
}

/** While typing, presence says so at most this often, and goes back to viewing this long after the last keystroke. */
export const TYPING_REPORT_MS = 10_000;
export const TYPING_IDLE_MS = 4_000;
export const REFUSAL_REFRESH_MS = 30_000;
/** After a return to the foreground, the reconnect is not shown for this long. */
export const RESUME_QUIET_MS = 1_000;
export const OUTBOX_POLL_FIRST_MS = 1_000;
export const OUTBOX_POLL_MAX_MS = 15_000;
/** Coalescing window for live streamed cloud `AgentEvent`s before merging and publishing a snapshot. */
export const STREAM_BATCH_MS = 60;

export interface CloudWorkspaceSessionOptions {
  scope: CommandScope;
  api: Pick<CloudApi, "open" | "enqueue" | "commandStatuses" | "cancelCommand" | "checkpoint" | "checkpoints"> & Partial<Pick<CloudApi, "doNotWake">>;
  secrets: SecretStorage;
  storage: BlobStorage;
  /** The workspace as the list last had it; null when it is not listed. */
  listed: () => CloudWorkspace | null;
  /**
   * Read the list again now. True when this workspace's organization was
   * read, so `listed()` is current; false when it could not be.
   */
  refreshList?: () => Promise<boolean>;
  clientInstallationId: string;
  appVersion: string;
  /**
   * The API refused an attachment the list said was possible (access taken
   * away, or the workspace stopped meanwhile): the list is out of date.
   * Called at most once in `REFUSAL_REFRESH_MS`.
   */
  onRefused?: () => void;
  link?: Partial<Pick<CloudLinkOptions, "createSocket" | "random" | "now" | "log">>;
}

const isEvent = (value: unknown): value is AgentEvent => !!value && typeof value === "object" && typeof (value as AgentEvent).seq === "number" && !!(value as AgentEvent).payload;

export class CloudWorkspaceSession {
  readonly keys: WorkspaceKeys;
  readonly outbox: CloudOutbox;
  readonly transcripts: CloudTranscripts;
  readonly client: WorkspaceRpcClient;
  readonly collab: WorkspaceCollab;
  /** Who this connection is, as the runtime last said (`rpc.hello`, `collab.state`, `collab.you`). */
  private you: WorkspaceYou | null = null;
  private participants: Participant[] = [];
  private readonly leases = new Map<string, TabLease>();
  private readonly notes = new Map<string, WorkspaceNote[]>();
  private refusedAt = -Infinity;
  private typing: { tabId: string; reportedAt: number; idle: ReturnType<typeof setTimeout> | null } | null = null;
  private readonly link: CloudWorkspaceLink;
  private readonly tabs = new Map<string, CloudTab>();
  private readonly listeners = new Set<() => void>();
  private readonly stops: (() => void)[] = [];
  private readonly terminalDetaches = new Set<() => void>();
  private readonly viewing = new Map<string, { stop: (() => void) | null; count: number }>();
  private readonly pendingEvents = new Map<string, AgentEvent[]>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly deferredCheckpoints = new Set<string>();
  private readonly checkpointLoads = new Map<string, Promise<void>>();
  private snapshot: CloudWorkspaceSnapshot;
  private error: string | null = null;
  private started = false;
  private closed = false;
  private paused = false;
  /** The live connection as it was when the app left the foreground, shown until it is back or a moment has passed. */
  private held: WorkspaceConnectionState | null = null;
  private heldTimer: ReturnType<typeof setTimeout> | null = null;
  private poll: ReturnType<typeof setTimeout> | null = null;
  private pollDelay = OUTBOX_POLL_FIRST_MS;

  constructor(private readonly options: CloudWorkspaceSessionOptions) {
    this.keys = new WorkspaceKeys(options.scope, options.secrets);
    this.outbox = new CloudOutbox({ scope: options.scope, api: options.api, keys: this.keys, storage: options.storage, random: options.link?.random, now: options.link?.now });
    this.transcripts = new CloudTranscripts(options.scope, options.api, this.keys, options.storage);
    this.link = new CloudWorkspaceLink({
      api: options.api,
      target: { orgId: options.scope.organizationId, workspaceId: options.scope.workspaceId },
      clientInstallationId: options.clientInstallationId,
      workspaceState: () => options.listed()?.state ?? null,
      appVersion: options.appVersion,
      ...options.link,
    });
    this.client = new WorkspaceRpcClient(this.link);
    this.collab = new WorkspaceCollab(this.client, () => `${(options.link?.now ?? Date.now)().toString(36)}-${Math.random().toString(36).slice(2)}`);
    this.snapshot = this.build();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): CloudWorkspaceSnapshot => this.snapshot;

  /** Read what is kept, then what the API has, and connect if the workspace is running. */
  async start(): Promise<void> {
    if (this.started || this.closed) return;
    this.started = true;
    this.stops.push(this.outbox.subscribe(() => this.publish()));
    this.stops.push(this.client.onState((state) => void this.connectionChanged(state)));
    this.stops.push(
      this.client.onNotification((notification) => {
        if (notification.event !== "session.tabs") return;
        const tabs = (notification.params as { tabs?: AgentTabInfo[] }).tabs;
        if (Array.isArray(tabs)) this.applyLive(tabs);
      }),
    );
    this.stops.push(
      this.collab.onEvent((event) => {
        if (event.type === "presence") this.participants = event.participants;
        else if (event.type === "lease") this.setLease(event.tabId, event.lease);
        else if (event.type === "note") this.addNotes(event.note.tabId, [event.note]);
        else if (event.type === "you") {
          const before = this.you?.role ?? null;
          const wasChecking = this.checking();
          this.you = event.you;
          // Access given, changed or taken away while connected, or known at last: bring everything in line with the new role.
          if (before !== event.you.role || (wasChecking && !this.checking())) {
            void this.reconcile();
            // Access taken away: the list says so too, and what this phone kept goes with it.
            if (this.unshared()) void this.options.refreshList?.().catch(() => false);
          }
        }
        this.publish();
      }),
    );
    await Promise.all([this.keys.load(), this.outbox.load()]);
    this.publish();
    // The app may have gone to the background while the above was read: then nothing connects until it is back (`resume`).
    if (!this.paused) this.link.start();
    await this.readCheckpoints();
    // Only what the server already has is followed. What never left the phone
    // waits: delivering it could start a workspace that has stopped since.
    if (this.followable()) this.startPolling();
  }

  /** The list was read again (the workspace may have started, stopped, or been taken away). */
  listChanged(): void {
    this.link.listChanged();
    if (this.followable()) this.startPolling();
    if (this.closed) return;
    const prev = this.getSnapshot();
    const next = this.build();
    if (
      prev.connection === next.connection &&
      prev.problem === next.problem &&
      prev.role === next.role &&
      prev.checkingAccess === next.checkingAccess &&
      prev.canApprove === next.canApprove &&
      prev.hasKey === next.hasKey &&
      prev.interrupts === next.interrupts &&
      prev.hasTerminal === next.hasTerminal &&
      prev.capabilities.hasFiles === next.capabilities.hasFiles &&
      prev.capabilities.hasGit === next.capabilities.hasGit &&
      prev.capabilities.hasTerminal === next.capabilities.hasTerminal &&
      prev.capabilities.hasAgentTerminal === next.capabilities.hasAgentTerminal &&
      prev.capabilities.hasSessionControls === next.capabilities.hasSessionControls &&
      prev.capabilities.hasAttachments === next.capabilities.hasAttachments &&
      prev.capabilities.hasFileAttachments === next.capabilities.hasFileAttachments &&
      prev.error === next.error &&
      prev.outbox === next.outbox &&
      prev.startOffer === next.startOffer &&
      prev.tabs.length === next.tabs.length
    ) {
      return;
    }
    this.snapshot = next;
    for (const listener of [...this.listeners]) listener();
  }

  /** Whether the list should be read again soon: the workspace is changing state, or was asked to start. */
  get changing(): boolean {
    const state = this.options.listed()?.state ?? null;
    if (state === "provisioning" || state === "resuming" || state === "suspending") return true;
    // A command the server took for a stopped workspace starts it: the list says when it runs.
    return state === "suspended" && this.outbox.awaiting;
  }

  /** The app left the foreground: let go of the connection. Nothing is forgotten. */
  pause(): void {
    if (this.closed) return;
    // Nothing is polled or posted from the background, also not by a list read that finishes later.
    this.paused = true;
    if (this.poll) clearTimeout(this.poll);
    this.poll = null;
    // What was shown as live stays shown as it was: the phone lets go of the connection (a backgrounded phone
    // holds none and asks nothing), and on return takes it up again before anyone needs to see a difference.
    const before = this.client.connection;
    if (before.state === "connected") this.held = before;
    this.link.close();
  }

  /** Back in the foreground. */
  resume(): void {
    if (this.closed) return;
    this.paused = false;
    // Not started yet: `start` connects by itself when it gets there.
    if (!this.started) return;
    if (this.held) {
      if (this.heldTimer) clearTimeout(this.heldTimer);
      // Longer than this and it is said: "Connecting…", as for any other reconnect.
      this.heldTimer = setTimeout(() => this.dropHeld(), RESUME_QUIET_MS);
    }
    this.link.start();
    if (this.followable()) this.startPolling();
  }

  /** The quiet moment after a return is over (or the connection is back): what is shown is what is. */
  private dropHeld(): void {
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
    if (!this.held) return;
    this.held = null;
    if (this.client.connection.state !== "connected") void this.connectionChanged(this.client.connection);
    else this.publish();
  }

  /** The person asked to connect again after the link stopped trying. */
  reconnect(): void {
    if (this.closed) return;
    this.link.reconnect();
  }

  /**
   * Deliver what is still on the phone. To a stopped workspace only with
   * `allowWake`: delivering starts it.
   */
  async deliverHeld(options: { allowWake?: boolean } = {}): Promise<void> {
    const verdict = await this.mayPost(!!options.allowWake);
    if (verdict === "would-wake" || verdict === "unavailable") throw new CloudSendError(verdict);
    if (verdict === "post" || verdict === "post-no-wake") await this.outbox.sync({ deliver: true, wake: verdict === "post", rouse: !!options.allowWake });
    if (verdict === "post-no-wake" && this.outbox.stopped) throw await this.stoppedMeanwhile();
    if (this.followable()) this.startPolling();
  }

  /**
   * Look at a tab: its checkpoint is brought up to date and, while connected,
   * it streams live. Returns the function that stops looking.
   */
  view(tabId: string): () => void {
    const entry = this.viewing.get(tabId) ?? { stop: null, count: 0 };
    entry.count += 1;
    this.viewing.set(tabId, entry);
    if (entry.count === 1) {
      if (this.client.connection.state === "connected") {
        if (this.deferredCheckpoints.has(tabId)) void this.readCheckpoint(tabId);
        void this.stream(tabId);
        this.present(tabId, "viewing");
        void this.loadNotes(tabId);
      } else void this.readCheckpoint(tabId);
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      entry.count -= 1;
      if (entry.count > 0) return;
      this.flushPendingEvents(tabId);
      entry.stop?.();
      this.viewing.delete(tabId);
      // Nothing follows it now: what it shows next is what was last seen.
      this.uncaught(tabId);
    };
  }

  /**
   * A prompt for the agent, optionally carrying images. To a stopped workspace
   * only with `allowWake`: it starts the workspace. When images are attached:
   * - While connected to a runtime with `composer/3`, uploads them via `session.attach`
   *   and references them in the encrypted mailbox command.
   * - While stopped/offline, refuses with clear 64 KB offline mailbox size guidance
   *   (images cannot travel inline in the offline mailbox and require a running runtime).
   */
  async send(tabId: string, text: string, options: { allowWake?: boolean; images?: readonly CloudImageAttachment[] } = {}): Promise<OutboxEntry> {
    const images = options.images;
    if (!images?.length) {
      return this.command(tabId, "send", { text }, options);
    }
    const { role } = this.snapshot;
    if (role !== "manager" && role !== "driver") throw new CloudSendError(role === "viewer" ? "read-only" : "unavailable");
    validateCloudImages(images);
    if (this.client.connection.state !== "connected") {
      const check = offlineAttachmentSizeGuidance(text, images);
      throw new CloudSendError("attachment-too-large", check.guidance ?? "Attachments require a running workspace.");
    }
    const refs = await this.uploadImages(tabId, images);
    return this.command(tabId, "send", { text, images: refs }, options);
  }

  /** Estimate whether text + attachments fit the 64 KB offline mailbox when the workspace is stopped. */
  validateOfflineAttachments(text: string, images: readonly CloudImageAttachment[]): OutboxSizeGuidance {
    return offlineAttachmentSizeGuidance(text, images);
  }

  /**
   * Upload prompt images in parts to the live runtime (`session.attach`, `composer/3`)
   * for the next message sent to `tabId`.
   */
  async uploadImages(tabId: string, images: readonly CloudImageAttachment[]): Promise<OutboxImageRef[]> {
    const { role } = this.snapshot;
    if (role !== "manager" && role !== "driver") throw new CloudSendError(role === "viewer" ? "read-only" : "unavailable");
    validateCloudImages(images);
    const sessionId = this.tabs.get(tabId)?.sessionId;
    if (!sessionId || this.client.connection.state !== "connected" || !this.snapshot.capabilities.hasAttachments) {
      throw new CloudSendError("unavailable", "Image attachments require a live connection to a compatible runtime.");
    }
    const refs: OutboxImageRef[] = [];
    for (const image of images) {
      const id = image.id && ATTACHMENT_ID_PATTERN.test(image.id) ? image.id : `img-${this.client.requestId().replace(/[^A-Za-z0-9_-]/g, "")}`;
      if (refs.some((ref) => ref.id === id)) continue;
      const cleaned = image.data.replace(/\s+/g, "");
      const parts = Math.max(1, Math.ceil(cleaned.length / CLOUD_IMAGE_PART_CHARS));
      for (let part = 0; part < parts; part++) {
        const chunk = cleaned.slice(part * CLOUD_IMAGE_PART_CHARS, (part + 1) * CLOUD_IMAGE_PART_CHARS);
        try {
          await this.client.mutate("session.attach", {
            sessionId,
            tabId,
            attachmentId: id,
            mediaType: image.mediaType,
            ...(image.name ? { name: image.name } : {}),
            offset: (part * CLOUD_IMAGE_PART_CHARS * 3) / 4,
            data: chunk,
            last: part === parts - 1,
          });
        } catch (error) {
          if (error instanceof WorkspaceRpcError) {
            const reason = (error.data as { reason?: string } | undefined)?.reason;
            if (reason === "image-too-large") throw new CloudSendError("attachment-too-large", error.message);
            if (error.code === "forbidden") throw new CloudSendError("read-only", error.message);
          }
          throw error;
        }
      }
      refs.push({ id, mediaType: image.mediaType, ...(image.name ? { name: image.name } : {}) });
    }
    return refs;
  }

  /** Switch a live agent tab's model (`session.setModel`, `session/4`, PRO-632). */
  async setModel(tabId: string, model: string): Promise<AgentTabInfo | null> {
    const trimmed = model.trim();
    if (!trimmed) throw new CloudSendError("unavailable", "Model is required.");
    return this.setTabSetting(tabId, "session.setModel", { model: trimmed });
  }

  /** Switch or clear a live agent tab's effort level (`session.setEffort`, `session/4`, PRO-632). */
  async setEffort(tabId: string, effort: string | null): Promise<AgentTabInfo | null> {
    const normalized = effort === null ? null : effort.trim() || null;
    return this.setTabSetting(tabId, "session.setEffort", { effort: normalized });
  }

  /**
   * Switch a live agent tab's permission mode (`session.setMode`, `session/4`, PRO-632).
   * Strictly refuses Bypass mode locally before any RPC is sent (preserving `BYPASS_NOT_FROM_PHONE`).
   */
  async setMode(tabId: string, mode: string): Promise<AgentTabInfo | null> {
    if (mode === BYPASS_MODE || mode === "bypass") {
      throw new CloudSendError("bypass-not-allowed", BYPASS_NOT_FROM_PHONE);
    }
    if (!isPhoneMode(mode)) {
      throw new CloudSendError("unavailable", `Unsupported permission mode: ${mode}`);
    }
    return this.setTabSetting(tabId, "session.setMode", { mode });
  }

  /** List shell terminals on the live runtime (`pty.list`, `pty/1` + `pty/2`). */
  async listTerminals(): Promise<{ epoch: string; terminals: PtyInfo[] }> {
    const { role, capabilities } = this.snapshot;
    if (role === null || role === "none" || this.client.connection.state !== "connected" || !capabilities.hasTerminal) {
      throw new CloudSendError("unavailable");
    }
    return this.client.listPtys();
  }

  /**
   * Subscribe to a terminal's live output and control/resize/exit notifications (`pty.attach`).
   * Viewers may observe read-only; driving requires `openTerminal` + driver/manager rights.
   */
  async subscribeTerminal(target: CloudTerminalTarget, handlers: PtyHandlers): Promise<PtyAttachment> {
    const ptyId = this.resolveTerminalTarget(target, "observe");
    const attachment = await this.client.attachPty(ptyId, handlers);
    const cleanup = () => {
      this.terminalDetaches.delete(cleanup);
      attachment.detach();
    };
    this.terminalDetaches.add(cleanup);
    return {
      cursor: attachment.cursor,
      detach: cleanup,
    };
  }

  /**
   * Take interactive control of a terminal (`pty.control`), optionally resizing and
   * starting an idle agent tab's CLI (`start: true`). Never wakes a stopped workspace passively.
   */
  async openTerminal(target: CloudTerminalTarget, options: { cols?: number; rows?: number; start?: boolean } = {}): Promise<PtyInfo> {
    const ptyId = this.resolveTerminalTarget(target, "drive");
    return this.client.controlPty(ptyId, options.cols, options.rows, { ...(options.start ? { start: true } : {}) });
  }

  /** Send keyboard input to a controlled terminal (`pty.write`). */
  async sendTerminalInput(target: CloudTerminalTarget, data: string, options: { report?: boolean } = {}): Promise<void> {
    const ptyId = this.resolveTerminalTarget(target, "drive");
    await this.client.write(ptyId, data, options);
  }

  /** Resize a controlled terminal (`pty.resize`). */
  async resizeTerminal(target: CloudTerminalTarget, cols: number, rows: number): Promise<{ cols: number; rows: number }> {
    const ptyId = this.resolveTerminalTarget(target, "drive");
    return this.client.resizePty(ptyId, cols, rows);
  }

  /**
   * Detach an active terminal subscription and, if this person currently holds the
   * agent tab's driver lease ("the wheel"), release it cleanly.
   */
  async releaseTerminal(target: CloudTerminalTarget, attachment?: PtyAttachment | null): Promise<void> {
    attachment?.detach();
    const tabId = typeof target === "string" ? (target.startsWith("tab:") ? target.slice(4) : null) : target.tabId;
    if (!tabId) return;
    const holderId = this.leases.get(tabId)?.holderId;
    const userId = this.you?.userId;
    if (holderId && userId && holderId === userId && this.collab.available) {
      await this.releaseWheel(tabId);
    }
  }

  steer(tabId: string, text: string): Promise<OutboxEntry> {
    return this.command(tabId, "steer", { text }, {});
  }

  /** The hard stop: the agent's process is ended and the tab's queued follow-ups are dropped. */
  stop(tabId: string): Promise<OutboxEntry> {
    return this.command(tabId, "stop", {}, {});
  }

  /**
   * Stop as Escape (#427): the running turn is interrupted and the agent's
   * process stays, with what is queued behind the turn. A live call, never
   * the mailbox (a queued Escape would land in some later turn), so only
   * while `snapshot.interrupts`. False when the tab had nothing running.
   */
  async interrupt(tabId: string): Promise<boolean> {
    const { role } = this.snapshot;
    if (role !== "manager" && role !== "driver") throw new CloudSendError(role === "viewer" ? "read-only" : "unavailable");
    const sessionId = this.tabs.get(tabId)?.sessionId;
    if (!sessionId || !this.client.hasCapability("session/3")) throw new CloudSendError("unavailable");
    return (await this.client.interruptAgentTab({ sessionId, tabId })).interrupted;
  }

  /**
   * Answer a permission request (`optionId`), or an agent's question
   * (`answers`: each question's text to its answer, `{}` to skip it, as the
   * desktop sends it; #979). The right to approve is its own right (contract
   * §21.4): a viewer who has it may answer, a driver who lacks it may not.
   * One decision per request.
   */
  decide(tabId: string, decision: { requestId: string; optionId: string } | { requestId: string; answers: Record<string, string> }): Promise<OutboxEntry> {
    if (!this.snapshot.canApprove) return Promise.reject(new CloudSendError("cannot-approve"));
    return this.command(tabId, "permission-decision", decision, {});
  }

  /** The person is typing in this tab's composer: others see it, at most every ten seconds. */
  typingIn(tabId: string): void {
    if (!this.collab.available) return;
    const now = Date.now();
    if (this.typing?.idle) clearTimeout(this.typing.idle);
    const reportedAt = this.typing?.tabId === tabId ? this.typing.reportedAt : 0;
    const report = now - reportedAt >= TYPING_REPORT_MS;
    this.typing = {
      tabId,
      reportedAt: report ? now : reportedAt,
      idle: setTimeout(() => {
        this.typing = null;
        this.present(tabId, "viewing");
      }, TYPING_IDLE_MS),
    };
    if (report) this.present(tabId, "typing");
  }

  /** A note for the people here. It is never sent to the agent and is kept only by the runtime. */
  async postNote(tabId: string, text: string): Promise<WorkspaceNote> {
    if (!this.collab.available) throw new CloudSendError("unavailable");
    const note = await this.collab.postNote(tabId, text);
    this.addNotes(tabId, [note]);
    this.publish();
    return note;
  }

  /** Take the tab's input lease ("the wheel"). Refused by the runtime while someone else holds it. */
  async takeWheel(tabId: string): Promise<void> {
    this.setLease(tabId, await this.collab.acquireLease(tabId));
    this.publish();
  }

  async releaseWheel(tabId: string): Promise<void> {
    await this.collab.releaseLease(tabId);
    this.setLease(tabId, null);
    this.publish();
  }

  /** Managers only: take the lease from whoever holds it. */
  async takeOverWheel(tabId: string): Promise<void> {
    this.setLease(tabId, await this.collab.takeOverLease(tabId));
    this.publish();
  }

  async cancel(clientCommandId: string): Promise<void> {
    await this.outbox.cancel(clientCommandId);
  }

  /** Let go of a message the runtime refused for good; a tab that is gone leaves with its last one. */
  async dismiss(clientCommandId: string): Promise<void> {
    await this.outbox.dismiss(clientCommandId);
    this.dropGone();
    this.publish();
  }

  /** The agents this workspace can start, as the start sheet offers them (`runtime.agents`). */
  async startAgents(options?: { refresh?: boolean }): Promise<StartAgent[]> {
    return startAgents(await this.client.runtimeAgentsReport(options));
  }

  /** Whether this workspace runtime supports per-workspace `agy acp --login` (`antigravity-login/1`). */
  canSignInAntigravity(): boolean {
    return this.client.hasCapability("antigravity-login/1");
  }

  antigravityStatus(): Promise<RuntimeAntigravityStatus> {
    return this.client.antigravityStatus();
  }

  antigravityStartSignIn(): Promise<RuntimeAntigravitySignInStatus> {
    return this.client.antigravityStartSignIn();
  }

  antigravityCompleteSignIn(flowId: string, code: string): Promise<RuntimeAntigravitySignInStatus> {
    return this.client.antigravityCompleteSignIn(flowId, code);
  }

  antigravityCancelSignIn(): Promise<RuntimeAntigravitySignInStatus> {
    return this.client.antigravityCancelSignIn();
  }

  antigravitySignOut(): Promise<RuntimeAntigravitySignInStatus> {
    return this.client.antigravitySignOut();
  }

  /**
   * A new conversation (`session.create`) in the narrow form a phone may
   * send. `clientRequestId` is kept by the caller: sent again after no
   * answer, the runtime answers with the conversation it already started.
   */
  async startConversation(params: { agent: string; model?: string; effort?: string; mode: string }, first: { title: string; prompt: string }, clientRequestId: string): Promise<StartedConversation> {
    const prompt = first.prompt.trim() ? first.prompt : undefined;
    const result = await this.client.mutate<{ sessionId: string; tabId: string; tab?: AgentTabInfo | null; startError?: string | null }>(
      "session.create",
      { ...params, title: first.title, ...(prompt ? { prompt } : {}) },
      clientRequestId,
    );
    this.showStarted(result.sessionId, result.tabId, result.tab ?? null);
    return { sessionId: result.sessionId, tabId: result.tabId, promptNotSent: !!result.startError };
  }

  /** Another agent tab beside the conversation's others (`session.addTab`); `clientRequestId` as above. */
  async addAgentTab(sessionId: string, params: { agent: string; model?: string; effort?: string; mode: string }, clientRequestId: string): Promise<{ sessionId: string; tabId: string }> {
    const result = await this.client.addSessionTab(sessionId, params, clientRequestId);
    this.showStarted(result.sessionId, result.tabId, result.tab ?? null);
    return { sessionId: result.sessionId, tabId: result.tabId };
  }

  /** Stop and let go of the connection. What is kept on the phone stays. */
  close(): void {
    this.closed = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = null;
    this.pendingEvents.clear();
    if (this.heldTimer) clearTimeout(this.heldTimer);
    this.heldTimer = null;
    if (this.poll) clearTimeout(this.poll);
    this.poll = null;
    if (this.typing?.idle) clearTimeout(this.typing.idle);
    this.typing = null;
    for (const entry of this.viewing.values()) entry.stop?.();
    this.viewing.clear();
    for (const detach of [...this.terminalDetaches]) detach();
    this.terminalDetaches.clear();
    for (const stop of this.stops.splice(0)) stop();
    this.transcripts.dispose();
    this.client.close();
  }

  /** Forget everything of this workspace on this phone (deleted, access removed, signed out). */
  async purge(): Promise<void> {
    const tabIds = [...this.tabs.keys()];
    this.close();
    await Promise.all([this.keys.clear(), this.outbox.clear(), ...tabIds.map((tabId) => this.transcripts.forget(tabId))]);
  }

  // ---- internals -----------------------------------------------------------

  private async setTabSetting(tabId: string, method: "session.setModel" | "session.setEffort" | "session.setMode", patch: Record<string, unknown>): Promise<AgentTabInfo | null> {
    const { role, capabilities } = this.snapshot;
    if (role !== "manager" && role !== "driver") throw new CloudSendError(role === "viewer" ? "read-only" : "unavailable");
    const sessionId = this.tabs.get(tabId)?.sessionId;
    if (!sessionId || this.client.connection.state !== "connected" || !capabilities.hasSessionControls) {
      throw new CloudSendError("unavailable");
    }
    const result = await this.client.mutate<{ tab?: AgentTabInfo | null }>(method, { sessionId, tabId, ...patch });
    const updated = result?.tab ?? null;
    if (updated) this.applyTabUpdate(updated);
    return updated;
  }

  private applyTabUpdate(info: AgentTabInfo): void {
    const tab = this.tabs.get(info.tabId);
    if (!tab) return;
    tab.sessionId = info.sessionId || tab.sessionId;
    tab.title = info.title ?? tab.title;
    tab.status = info.status;
    tab.pendingPermissions = info.pendingPermissions ?? tab.pendingPermissions;
    tab.followUps = info.followUps ?? tab.followUps;
    if (info.harness) {
      tab.settings = {
        agent: info.harness,
        model: info.requestedModel ?? info.model ?? null,
        effort: info.requestedEffort ?? info.effort ?? null,
        mode: info.requestedPermissionMode ?? info.permissionMode ?? null,
      };
    }
    if (info.lease !== undefined) this.setLease(info.tabId, info.lease);
    this.publish();
  }

  private resolveTerminalTarget(target: CloudTerminalTarget, access: "observe" | "drive"): string {
    const { role, capabilities } = this.snapshot;
    if (access === "drive") {
      if (role !== "manager" && role !== "driver") throw new CloudSendError(role === "viewer" ? "read-only" : "unavailable");
    } else if (role === null || role === "none") {
      throw new CloudSendError("unavailable");
    }
    if (this.client.connection.state !== "connected") {
      const listedState = this.options.listed()?.state ?? null;
      if (access === "drive" && (listedState === "suspended" || listedState === "suspending")) {
        throw new CloudSendError("would-wake");
      }
      throw new CloudSendError("unavailable");
    }
    const ptyId = typeof target === "string" ? target : agentPtyId(target.tabId);
    const isAgentPty = ptyId.startsWith("tab:");
    if (isAgentPty ? !capabilities.hasAgentTerminal : !capabilities.hasTerminal) {
      throw new CloudSendError("unavailable");
    }
    return ptyId;
  }

  private async command(tabId: string, kind: CommandKind, payload: OutboxPayload, options: { allowWake?: boolean }): Promise<OutboxEntry> {
    const { role } = this.snapshot;
    // A viewer reads. The server and the runtime refuse too; this saves the round trip and says why.
    // A decision needs the right to approve (checked by the caller), not a role that may send.
    if (kind !== "permission-decision" && role !== "manager" && role !== "driver") throw new CloudSendError(role === "viewer" ? "read-only" : "unavailable");
    if (role === null || role === "none") throw new CloudSendError("unavailable");
    const verdict = await this.mayPost(!!options.allowWake);
    if (verdict === "would-wake" || verdict === "unavailable") throw new CloudSendError(verdict);
    // "hold": whether the workspace runs is not known just now, so the command is kept and not posted.
    const entry = await this.outbox.enqueue(tabId, kind, payload, { post: verdict !== "hold", wake: verdict !== "post-no-wake" }).catch(async (error: unknown) => {
      throw error instanceof OutboxError && error.code === "stopped" ? await this.stoppedMeanwhile() : error;
    });
    if (this.client.connection.state === "connected") void this.client.nudgeMailbox().catch(() => undefined);
    if (this.followable()) this.startPolling();
    return entry;
  }

  /**
   * Whether a command may be posted now. The server starts a stopped
   * workspace for any command, so without the person's agreement one is
   * posted in a way that cannot start it:
   *
   * - "post-no-wake": with `wake: false`, to a server that knows it. The
   *   server refuses a workspace that is not running and stores nothing, so
   *   one stopped a moment ago is never started by this.
   * - against an older server, only to a workspace seen running: connected
   *   to, or listed as running by a list read for this question (what was
   *   read earlier may be stale: it can have been stopped from elsewhere
   *   since).
   */
  private async mayPost(allowWake: boolean): Promise<"post" | "post-no-wake" | "hold" | "would-wake" | "unavailable"> {
    const stateNow = () => this.options.listed()?.state ?? null;
    const connected = () => this.client.connection.state === "connected";
    if (stateNow() === "attention-required" && this.client.connection.state !== "connected") throw new CloudSendError("needs-attention");
    if (stateNow() === null || stateNow() === "archived") return "unavailable";
    if (allowWake) return "post";
    if (await this.options.api.doNotWake?.().catch(() => false)) {
      const listed = stateNow();
      if (listed === "attention-required" && this.client.connection.state !== "connected") throw new CloudSendError("needs-attention");
      if (listed === null || listed === "archived") return "unavailable";
      // Listed as stopped and not connected: ask without a request that would be refused.
      if (this.client.connection.state !== "connected" && (listed === "suspended" || listed === "suspending")) return "would-wake";
      return "post-no-wake";
    }
    if (this.client.connection.state === "connected") return "post";
    const fresh = this.options.refreshList ? await this.options.refreshList().catch(() => false) : true;
    const state = stateNow();
    if (state === "attention-required" && !connected()) throw new CloudSendError("needs-attention");
    if (state === null || state === "archived") return "unavailable";
    if (state === "suspended" || state === "suspending") return "would-wake";
    return fresh ? "post" : "hold";
  }

  /** The server refused a `wake: false` command: the workspace stopped since the list was read. */
  private async stoppedMeanwhile(): Promise<CloudSendError> {
    await this.options.refreshList?.().catch(() => false);
    return new CloudSendError(this.options.listed()?.state === "attention-required" ? "needs-attention" : "would-wake");
  }

  /** Whether the outbox has anything to follow or deliver without asking the person. */
  private followable(): boolean {
    if (this.closed || this.paused) return false;
    if (this.outbox.awaiting) return true;
    const state = this.options.listed()?.state ?? null;
    return this.outbox.unsent && state !== null && state !== "archived" && state !== "suspended" && state !== "suspending";
  }

  /** Read command states, and deliver what is unsent only when that starts nothing. */
  private async syncOutbox(): Promise<boolean> {
    if (this.paused) return false;
    const verdict = this.outbox.unsent ? await this.mayPost(false).catch((error: unknown) => {
      if (error instanceof CloudSendError && error.code === "needs-attention") return "hold" as const;
      throw error;
    }) : "hold";
    const deliver = verdict === "post" || verdict === "post-no-wake";
    // Deciding took a request (the list read). If the app went to the background meanwhile, nothing is
    // posted or polled now; and the check is made again before each message, so none leaves after that moment.
    if (this.paused) return false;
    const changed = await this.outbox.sync({ deliver: deliver && (() => !this.paused), wake: verdict !== "post-no-wake" });
    // Refused as stopped: the list is behind. Once it says so, nothing is delivered until the person agrees.
    if (verdict === "post-no-wake" && this.outbox.stopped) void this.options.refreshList?.().catch(() => false);
    return changed;
  }

  private async connectionChanged(state: WorkspaceConnectionState): Promise<void> {
    if (this.closed) return;
    // Whatever is shown meanwhile (the quiet moment after a return), events can go unheard from here on.
    if (state.state !== "connected") for (const tabId of this.tabs.keys()) this.uncaught(tabId);
    if (state.state === "connected") {
      this.held = null;
      if (this.heldTimer) clearTimeout(this.heldTimer);
      this.heldTimer = null;
    }
    // Away, or just back: what was shown stays as it was until the connection is back or the quiet moment ends.
    if (state.state !== "connected" && this.held) return;
    if (state.state !== "connected") {
      // What the runtime said of each tab is now the last known state, not the live one.
      for (const tab of this.tabs.values()) tab.source = "checkpoint";
      // Who is here and who drives is only known while connected.
      this.you = null;
      this.participants = [];
      this.leases.clear();
      this.publish();
      const problem = this.link.problem;
      if (state.state === "stopped" && problem?.kind === "api" && !problem.unreachable) {
        const now = Date.now();
        if (now - this.refusedAt >= REFUSAL_REFRESH_MS) {
          this.refusedAt = now;
          this.options.onRefused?.();
        }
      }
      return;
    }
    this.you = state.you ?? null;
    this.publish();
    await this.reconcile();
  }

  /** Bring keys, tabs, presence and the outbox in line with the runtime, for the role this person has now. */
  private async reconcile(): Promise<void> {
    if (this.closed || this.client.connection.state !== "connected") return;
    try {
      if (collabGranted(this.client.connection)) {
        try {
          const collab = await this.collab.state();
          this.you = collab.you;
          this.participants = collab.participants;
          this.leases.clear();
          for (const lease of collab.leases) this.setLease(lease.tabId, lease);
        } catch {
          // Refused for someone with no role; `you` from the hello stands.
        }
      }
      // The runtime does not know yet who may see what, and refuses everything until it does:
      // nothing is asked, and `collab.you` says when it knows (#475).
      if (this.checking()) {
        this.error = null;
        this.publish();
        return;
      }
      // Not shared with this person: the runtime refuses everything, so nothing is asked.
      if (this.unshared()) {
        // And nothing of it is held in memory either: no conversation, no tab titles, no notes, no one's presence.
        for (const entry of this.viewing.values()) {
          entry.stop?.();
          entry.stop = null;
        }
        this.tabs.clear();
        this.notes.clear();
        this.leases.clear();
        this.participants = [];
        this.error = null;
        this.publish();
        return;
      }
      // The key comes first: without it nothing can be sealed or opened.
      await this.keys.refresh(this.client).catch(() => undefined);
      this.applyLive(await this.client.listAgentTabs());
      // A checkpoint this phone could not open before it was handed the key opens now.
      for (const tab of [...this.tabs.values()]) if (tab.noKey) void this.readCheckpoint(tab.tabId);
      for (const [tabId, entry] of this.viewing) {
        if (!entry.stop) void this.stream(tabId);
        this.present(tabId, "viewing");
        void this.loadNotes(tabId);
      }
      if (await this.syncOutbox().catch(() => false)) this.publish();
      if (this.followable()) this.startPolling();
      this.error = null;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
    }
    this.publish();
  }

  /**
   * The runtime keeps a member list and this person is not on it. A runtime
   * from before sharing reports role `none` with `listed: false`: that says
   * nothing about access, and everything is asked as before.
   */
  private unshared(): boolean {
    return this.you?.role === "none" && this.you.listed !== false;
  }

  /** Connected to a runtime that has said who it is, but not yet whether this person has access. */
  private checking(): boolean {
    return this.client?.connection.state === "connected" && collabGranted(this.client.connection) && this.you?.listed === false;
  }

  private present(tabId: string, activity: "viewing" | "typing"): void {
    if (!this.collab.available || this.unshared()) return;
    void this.collab.updatePresence({ tabId, activity }).catch(() => undefined);
  }

  private async loadNotes(tabId: string): Promise<void> {
    if (!this.collab.available || this.unshared()) return;
    try {
      const { notes } = await this.collab.listNotes(tabId, { limit: 100 });
      this.addNotes(tabId, notes);
      this.publish();
    } catch {
      // Notes are an extra: the conversation stands without them.
    }
  }

  private addNotes(tabId: string, incoming: WorkspaceNote[]): void {
    const byId = new Map((this.notes.get(tabId) ?? []).map((note) => [note.id, note]));
    for (const note of incoming) if (note.tabId === tabId) byId.set(note.id, note);
    this.notes.set(tabId, [...byId.values()].sort((left, right) => left.createdAt - right.createdAt));
  }

  private setLease(tabId: string, lease: TabLease | null | undefined): void {
    if (lease && typeof lease.holderId === "string") this.leases.set(tabId, lease);
    else this.leases.delete(tabId);
  }

  /** A tab the runtime just started: shown at once, before its next tab list says so. */
  private showStarted(sessionId: string, tabId: string, info: AgentTabInfo | null): void {
    const tab = this.tab(tabId);
    tab.sessionId = sessionId;
    tab.title = info?.title ?? tab.title;
    tab.status = info?.status ?? tab.status;
    tab.source = "live";
    tab.gone = false;
    this.publish();
    void this.client.listAgentTabs().then((tabs) => this.applyLive(tabs), () => undefined);
  }

  /** Whether this phone holds a message for `tabId` that did not reach it: one on its way, or one refused because the tab is gone. */
  private holdsFor(tabId: string): boolean {
    return this.outbox.entries().some((entry) => entry.tabId === tabId && (entry.kind === "send" || entry.kind === "steer")
      && (entry.state === "unsent" || entry.state === "queued" || entry.state === "leased" || (entry.state === "rejected" && entry.category === "tab-unknown")));
  }

  /** A gone tab with nothing held for it any more leaves. */
  private dropGone(): void {
    for (const tab of [...this.tabs.values()]) {
      if (!tab.gone || this.holdsFor(tab.tabId)) continue;
      this.tabs.delete(tab.tabId);
      void this.transcripts.forget(tab.tabId);
    }
  }

  private applyLive(tabs: AgentTabInfo[]): void {
    const seen = new Set<string>();
    for (const info of tabs) {
      seen.add(info.tabId);
      const tab = this.tab(info.tabId);
      tab.sessionId = info.sessionId || tab.sessionId;
      tab.title = info.title ?? tab.title;
      tab.status = info.status;
      tab.pendingPermissions = info.pendingPermissions ?? [];
      tab.followUps = info.followUps ?? [];
      tab.source = "live";
      tab.gone = false;
      if (info.harness) tab.settings = { agent: info.harness, model: info.requestedModel ?? info.model ?? null, effort: info.requestedEffort ?? info.effort ?? null, mode: info.requestedPermissionMode ?? info.permissionMode ?? null };
      if (info.lease !== undefined) this.setLease(info.tabId, info.lease);
    }
    // The runtime's list is the tabs there are: one it no longer names was closed. It stays only
    // while this phone holds a message for it, so the person sees that message was not sent (25.10).
    for (const [tabId, tab] of [...this.tabs]) {
      if (seen.has(tabId)) continue;
      if (this.holdsFor(tabId)) {
        tab.gone = true;
        tab.followUps = [];
        const watching = this.viewing.get(tabId);
        watching?.stop?.();
        if (watching) watching.stop = null;
        continue;
      }
      this.tabs.delete(tabId);
      void this.transcripts.forget(tabId);
    }
    this.publish();
  }

  private enqueueEvent(tabId: string, raw: AgentEvent): void {
    if (this.closed || !this.tabs.has(tabId)) return;
    let queue = this.pendingEvents.get(tabId);
    if (!queue) {
      queue = [];
      this.pendingEvents.set(tabId, queue);
    }
    queue.push(raw);
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.flushPendingEvents();
      }, STREAM_BATCH_MS);
    }
  }

  /** Merge buffered streamed events into tab state; publishes once if any changed. */
  private flushPendingEvents(onlyTabId?: string, publish = true): boolean {
    if (onlyTabId === undefined && this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    let changed = false;
    if (onlyTabId !== undefined) {
      const queued = this.pendingEvents.get(onlyTabId);
      if (queued?.length) {
        this.pendingEvents.delete(onlyTabId);
        const current = this.tabs.get(onlyTabId);
        if (current) {
          const next = mergeAgentEvents(current.events, queued);
          if (next !== current.events) {
            current.events = next;
            changed = true;
          }
        }
      }
      if (this.pendingEvents.size === 0 && this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
    } else if (this.pendingEvents.size > 0) {
      for (const [id, queued] of this.pendingEvents) {
        if (!queued.length) continue;
        const current = this.tabs.get(id);
        if (!current) continue;
        const next = mergeAgentEvents(current.events, queued);
        if (next !== current.events) {
          current.events = next;
          changed = true;
        }
      }
      this.pendingEvents.clear();
    }
    if (changed && publish) this.publish();
    return changed;
  }

  private async stream(tabId: string): Promise<void> {
    const entry = this.viewing.get(tabId);
    const tab = this.tabs.get(tabId);
    if (!entry || entry.stop || !tab?.sessionId || tab.gone) return;
    entry.stop = () => undefined;
    try {
      const stop = await this.client.subscribeSession(
        tab.sessionId,
        tabId,
        (raw) => {
          if (!isEvent(raw)) return;
          this.enqueueEvent(tabId, raw);
        },
        {
          onEvents: (batch) => {
            for (const raw of batch) {
              if (isEvent(raw)) this.enqueueEvent(tabId, raw);
            }
          },
          onStatus: (change) => {
            const current = this.tabs.get(tabId);
            if (!current) return;
            this.flushPendingEvents(tabId, false);
            current.status = change.status;
            this.publish();
          },
          // The runtime's history after the cursor is all here (again after each resume): caught up, while still looked at and connected.
          onReplayed: () => {
            const current = this.tabs.get(tabId);
            if (!current || this.viewing.get(tabId) !== entry || this.client.connection.state !== "connected") return;
            const flushed = this.flushPendingEvents(tabId, false);
            if (current.continuous) {
              if (flushed) this.publish();
              return;
            }
            current.continuous = true;
            this.publish();
          },
          onOversized: () => {
            if (this.viewing.get(tabId) !== entry) return;
            this.uncaught(tabId);
            void this.readCheckpoint(tabId);
          },
        },
      );
      if (this.viewing.get(tabId) === entry) entry.stop = stop;
      else stop();
    } catch {
      entry.stop = null;
      this.uncaught(tabId);
      // Not streaming: the checkpoint is what there is.
      void this.readCheckpoint(tabId);
    }
  }

  /** A tab's feed no longer holds (see `CloudTab.continuous`). */
  private uncaught(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab?.continuous) return;
    tab.continuous = false;
    this.publish();
  }

  /**
   * Discover every tab the API has a checkpoint for, loading only the active
   * (viewed or first) tab's checkpoint immediately and deferring unopened tabs
   * until `view(tabId)` opens them.
   */
  private async readCheckpoints(): Promise<void> {
    let metas;
    try {
      metas = await this.options.api.checkpoints(this.options.scope.organizationId, this.options.scope.workspaceId);
    } catch (error) {
      this.error = error instanceof CloudApiError ? error.code : "cloud_workspace_unavailable";
      this.publish();
      return;
    }
    if (this.closed || !metas.length) return;
    let addedTab = false;
    for (const meta of metas) {
      if (!this.tabs.has(meta.tabId)) {
        this.tab(meta.tabId);
        addedTab = true;
      }
      this.deferredCheckpoints.add(meta.tabId);
    }
    if (addedTab) this.publish();
    const viewed = metas.filter((meta) => this.viewing.has(meta.tabId)).map((meta) => meta.tabId);
    const immediate = viewed.length ? viewed : [metas[0].tabId];
    await Promise.all(immediate.map((tabId) => this.readCheckpoint(tabId)));
  }

  private readCheckpoint(tabId: string): Promise<void> {
    const existing = this.checkpointLoads.get(tabId);
    if (existing) return existing;
    this.deferredCheckpoints.delete(tabId);
    const task = (async () => {
      let cached;
      let fresh;
      try {
        cached = await this.transcripts.cached(tabId);
        if (this.closed) return;
        if (cached.kind === "transcript") this.applyCheckpoint(tabId, cached);
        fresh = await this.transcripts.refresh(tabId, cached);
      } catch (error) {
        this.error = error instanceof CloudApiError ? error.code : "cloud_workspace_transcript_unreadable";
        this.publish();
        return;
      }
      if (this.closed) return;
      if (fresh.kind === "none" || fresh === cached) return;
      this.applyCheckpoint(tabId, fresh);
    })();
    this.checkpointLoads.set(tabId, task);
    return task.finally(() => {
      if (this.checkpointLoads.get(tabId) === task) this.checkpointLoads.delete(tabId);
    });
  }

  private applyCheckpoint(tabId: string, read: Awaited<ReturnType<CloudTranscripts["refresh"]>>): void {
    this.flushPendingEvents(tabId, false);
    const live = this.tabs.get(tabId)?.source === "live";
    const tab = this.tab(tabId);
    if (read.kind === "no-key") {
      tab.noKey = tab.events.length === 0;
      this.publish();
      return;
    }
    if (read.kind !== "transcript") return;
    const { projection } = read;
    tab.noKey = false;
    tab.sessionId = tab.sessionId ?? projection.sessionId;
    tab.events = mergeAgentEvents(tab.events, projection.events.filter(isEvent));
    tab.truncated = projection.truncated;
    // While connected the runtime's own word on status and title stands.
    if (!live) {
      tab.title = projection.title ?? projection.session?.title ?? tab.title;
      tab.status = projection.status;
      tab.pendingPermissions = projection.pendingPermissions;
      tab.followUps = projection.followUps;
    }
    this.publish();
  }

  private tab(tabId: string): CloudTab {
    let tab = this.tabs.get(tabId);
    if (!tab) {
      tab = { tabId, sessionId: null, title: null, status: "idle", source: "checkpoint", pendingPermissions: [], followUps: [], events: [], truncated: false, noKey: false, continuous: false, gone: false, settings: null };
      this.tabs.set(tabId, tab);
    }
    return tab;
  }

  private startPolling(): void {
    this.pollDelay = OUTBOX_POLL_FIRST_MS;
    if (this.poll || this.closed) return;
    const tick = async () => {
      this.poll = null;
      const changed = await this.syncOutbox().catch(() => false);
      if (this.closed || !this.followable()) return;
      this.pollDelay = changed ? OUTBOX_POLL_FIRST_MS : Math.min(OUTBOX_POLL_MAX_MS, this.pollDelay * 2);
      this.poll = setTimeout(() => void tick(), this.pollDelay);
    };
    this.poll = setTimeout(() => void tick(), this.pollDelay);
  }

  private build(): CloudWorkspaceSnapshot {
    const actual = this.client?.connection ?? { state: "idle" as const };
    const connection = this.held && actual.state !== "connected" ? this.held : actual;
    const listed = this.options.listed();
    const said = connection.state === "connected" ? (this.you ?? connection.you ?? null) : null;
    const you = said && said.listed !== false ? said : (listed?.you ?? null);
    const available = collabGranted(connection);
    const capabilities = cloudCapabilities(connection);
    return {
      connection,
      collab: {
        available,
        userId: said?.userId ?? null,
        participants: available ? (this.participants ?? []) : [],
        leases: available ? Object.fromEntries(this.leases ?? []) : {},
        notes: Object.fromEntries(this.notes ?? []),
      },
      problem: this.link?.problem ?? null,
      role: (you?.role as CloudRole | undefined) ?? null,
      checkingAccess: connection.state === "connected" && available && said?.listed === false,
      canApprove: you?.canApprove === true,
      hasKey: !!this.keys?.current(),
      // As shown: in the moment after a trip to the home screen an interrupt is refused, never turned into the stop that ends the process.
      interrupts: connection.state === "connected" && connection.capabilities.includes("session/3"),
      hasTerminal: capabilities.hasTerminal,
      hasDesktop: capabilities.hasDesktop,
      capabilities,
      startOffer: startOffer(actual, actual.state === "connected" ? (this.you ?? actual.you ?? null) : null, listed?.you?.role ?? null),
      tabs: [...(this.tabs?.values() ?? [])].map((tab) => ({ ...tab })),
      outbox: this.outbox?.entries() ?? [],
      error: this.error,
    };
  }

  private publish(): void {
    if (this.closed) return;
    this.snapshot = this.build();
    for (const listener of [...this.listeners]) listener();
  }
}
