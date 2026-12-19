import { sha256 } from "@noble/hashes/sha256";
import type { RpcWireRequest } from "@terminalx/portable/rpc";
import type { WorkspaceConnectionState, WorkspaceTransport, WorkspaceYou } from "@terminalx/portable/workspace";
import { RelayPhoneHelloSchema, type PairingOffer } from "../pairing/contracts";
import { parsePairingCodeOrThrow } from "../pairing/parse";
import { MobileE2EESession, type RandomSource } from "../transport/e2ee-session";
import { secureRandom } from "../transport/random";
import { CloudApiError, type AttachTicket, type CloudApi } from "./api";
import { b64 } from "./crypto";
import { resumeLogDetail } from "./resume";

/**
 * The phone's connection to one cloud workspace's runtime: the transport the
 * shared `WorkspaceRpcClient` runs on (`packages/portable/src/workspace.ts`).
 * It follows the desktop's supervisor (`src-tauri/src/remote/client.rs`):
 *
 *   open (API) → relay attach with the ticket → the end-to-end encrypted
 *   handshake the phone already speaks → `rpc.hello` → frames.
 *
 * Looking never wakes compute, and this class cannot: it has no call that
 * resumes a workspace. It asks for an attachment only while the list says the
 * workspace is running; for a stopped or archived one it parks as
 * `suspended` and waits to be told the list changed (`listChanged`). A
 * stopped workspace is resumed only by a queued command, which is the
 * mailbox's business, not this connection's.
 *
 * A phone is always a `participate` attachment (session scope).
 */

export const WORKSPACE_PROTOCOL = "terminalx-workspace-rpc/1";
/**
 * What a phone asks for: agent sessions (`session/3` is Stop as an interrupt, #427;
 * `session/4` is live model/effort/non-Bypass mode switching, PRO-632), terminals
 * (`pty/1`, `pty/2`, `agent-pty/1`, PRO-632), read-only files and Git (`fs/1`,
 * `git/1`, PRO-626), prompt attachments (`composer/3`, `composer/4`, PRO-632),
 * the content key, sharing, and the person's own bots that live there (`bots/1`,
 * PRO-482: their questions and the answers to them).
 */
export const PHONE_CAPABILITIES = [
  "session/1",
  "session/2",
  "session/3",
  "session/4",
  "pty/1",
  "pty/2",
  "agent-pty/1",
  "fs/1",
  "git/1",
  "composer/3",
  "composer/4",
  "keys/1",
  "collab/1",
  "agents/1",
  "bots/1",
  "cloud-desktop/1",
] as const;

/** Negotiated workspace capabilities granted by the runtime in `rpc.hello` (PRO-626, PRO-632). */
export interface CloudCapabilities {
  hasFiles: boolean;
  hasGit: boolean;
  hasTerminal: boolean;
  hasAgentTerminal: boolean;
  hasDesktop: boolean;
  hasSessionControls: boolean;
  hasAttachments: boolean;
  hasFileAttachments: boolean;
}

const NO_CAPABILITIES: CloudCapabilities = {
  hasFiles: false,
  hasGit: false,
  hasTerminal: false,
  hasAgentTerminal: false,
  hasDesktop: false,
  hasSessionControls: false,
  hasAttachments: false,
  hasFileAttachments: false,
};

/** Whether the connected runtime granted workspace inspection, terminal, desktop, session-control, and attachment capabilities during `rpc.hello`. */
export function cloudCapabilities(connection: WorkspaceConnectionState): CloudCapabilities {
  if (connection.state !== "connected") return { ...NO_CAPABILITIES };
  const granted = Array.isArray(connection.capabilities) ? connection.capabilities : [];
  const has = (capability: string) => granted.includes(capability);
  return {
    hasFiles: has("fs/1"),
    hasGit: has("git/1"),
    hasTerminal: has("pty/1"),
    hasAgentTerminal: has("pty/1") && has("agent-pty/1"),
    hasDesktop: has("cloud-desktop/1"),
    hasSessionControls: has("session/4"),
    hasAttachments: has("composer/3"),
    hasFileAttachments: has("composer/3") && has("composer/4"),
  };
}

const HANDSHAKE_TIMEOUT_MS = 15_000;
const BACKOFF_FIRST_MS = 250;
const BACKOFF_MAX_MS = 60_000;
/** Failed attempts in a row before the link stops by itself and waits to be asked (`reconnect`). */
export const MAX_ATTEMPTS = 8;
/** How long a connection has to stay up before the failures before it are forgotten. */
export const STABLE_AFTER_MS = 30_000;
const WAITING_POLL_MS = 1_500;
const WAITING_POLL_MAX_MS = 15_000;
/** Polls for a runtime that is not ready before giving up (about four minutes). */
export const MAX_WAITS = 20;
/** A ticket this close to its expiry is not used for a new connection. */
const TICKET_MARGIN_MS = 10_000;

type SocketLike = Pick<WebSocket, "send" | "close" | "readyState"> & {
  binaryType: string;
  OPEN: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: (() => void) | null;
  onclose: ((event: { code?: number }) => void) | null;
};

export interface CloudLinkOptions {
  api: Pick<CloudApi, "open"> & { serverNow?: () => number };
  target: { orgId: string; workspaceId: string };
  clientInstallationId: string;
  /** The workspace's state as the list last said it (`ready`, `suspended`, `provisioning`, `archived`, …); null when it is not listed. */
  workspaceState: () => string | null;
  appVersion: string;
  createSocket?: (url: string) => SocketLike;
  random?: RandomSource;
  now?: () => number;
  /** The phone's connection log: a refused `open` is written there with its code (#1290). */
  log?: (level: "info" | "warning" | "error", message: string, detail?: string) => void;
}

/** Why the connection is not up, beside its state: the API's or the relay's own word, for the screen to put in words. */
export type CloudLinkProblem =
  | { kind: "api"; code: string; unreachable: boolean }
  | { kind: "relay"; code: number | null }
  | { kind: "protocol"; message: string }
  /** Tried long enough: nothing more is attempted until the person asks (`reconnect`). */
  | { kind: "gave-up" }
  | null;

export class CloudWorkspaceLink implements WorkspaceTransport {
  private readonly messages = new Set<(message: unknown) => void>();
  private readonly states = new Set<(state: WorkspaceConnectionState) => void>();
  private current: WorkspaceConnectionState = { state: "idle" };
  private issue: CloudLinkProblem = null;
  private socket: SocketLike | null = null;
  private session: MobileE2EESession | null = null;
  private running = false;
  private attempt = 0;
  private waits = 0;
  /** The listed state this link last acted on: a list read that says the same changes nothing. */
  private actedOn: string | null | undefined = undefined;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  /** The offer of the attachment in use: the relay and the runtime's pinned key. */
  private offer: PairingOffer | null = null;
  /** Installed after an invite connect, in memory only: reconnects use it instead of a new pairing. */
  private resumeToken: string | null = null;
  private refreshPairing = false;
  private calls = 0;
  private readonly pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  /** Bumped whenever the connection in progress is abandoned, so its late callbacks do nothing. */
  private generation = 0;

  constructor(private readonly options: CloudLinkOptions) {}

  get state(): WorkspaceConnectionState {
    return this.current;
  }

  /** What stands in the way, when not connected. */
  get problem(): CloudLinkProblem {
    return this.issue;
  }

  /** Start connecting, and keep the connection up until `close`. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.attempt = 0;
    this.waits = 0;
    void this.attach();
  }

  /** The person asked to try again (after the link gave up, or was refused). */
  reconnect(): void {
    if (!this.running) return this.start();
    if (this.current.state === "connected" || this.socket) return;
    this.clearTimer();
    this.attempt = 0;
    this.waits = 0;
    void this.attach();
  }

  /**
   * The workspace list was read again. Only a state that differs from the
   * one this link last acted on makes it look again: a list that says the
   * same never causes another request, however often it is read.
   */
  listChanged(): void {
    if (!this.running) return;
    const listed = this.options.workspaceState();
    if (listed === this.actedOn) return;
    const parked = this.current.state === "suspended" || this.current.state === "stopped" || this.current.state === "waitingForRuntime";
    if (parked && !this.socket) {
      this.clearTimer();
      this.attempt = 0;
      this.waits = 0;
      void this.attach();
    }
  }

  send(frame: RpcWireRequest): boolean {
    // Refused at once while not connected, so the caller resends after the next connect.
    if (this.current.state !== "connected" || !this.socket || !this.session || this.socket.readyState !== this.socket.OPEN) return false;
    this.socket.send(this.session.sealText(JSON.stringify(frame)));
    return true;
  }

  onMessage(listener: (message: unknown) => void): () => void {
    this.messages.add(listener);
    return () => this.messages.delete(listener);
  }

  onState(listener: (state: WorkspaceConnectionState) => void): () => void {
    this.states.add(listener);
    return () => this.states.delete(listener);
  }

  close(): void {
    this.running = false;
    this.clearTimer();
    this.dropSocket();
    // The invite of the offer held was used: the next start needs a new one.
    if (this.offer) this.refreshPairing = true;
    this.resumeToken = null;
    this.offer = null;
    this.setState({ state: "idle" });
  }

  // ---- supervisor ----------------------------------------------------------

  private async attach(): Promise<void> {
    if (!this.running) return;
    const generation = ++this.generation;
    const listed = this.options.workspaceState();
    this.actedOn = listed;
    // Never asked of a workspace that is not running: asking is how a desktop
    // wakes one, and a phone only looks.
    if (listed !== "ready" && listed !== "attention-required") {
      this.issue = null;
      if (listed === "provisioning" || listed === "resuming") {
        // Nothing to ask yet; the list says when it runs (`listChanged`).
        this.setState({ state: "waitingForRuntime" });
      } else if (listed === "suspended" || listed === "archived") {
        this.setState({ state: "suspended" });
      } else {
        // Not listed for this person, or deleted: nothing to connect to.
        this.setState({ state: "stopped" });
      }
      return;
    }
    this.setState(this.attempt === 0 ? { state: "opening" } : this.current);
    let attachment;
    try {
      attachment = await this.options.api.open(this.options.target.orgId, this.options.target.workspaceId, this.options.clientInstallationId, { refreshPairing: this.refreshPairing });
    } catch (error) {
      if (generation !== this.generation || !this.running) return;
      const api = error instanceof CloudApiError ? error : new CloudApiError("cloud_workspace_unavailable", null);
      this.issue = { kind: "api", code: api.code, unreachable: api.unreachable };
      if (!api.unreachable) this.options.log?.("error", "Cloud workspace connect refused", resumeLogDetail({ stage: "open", code: api.code, status: api.status }, this.options.target.workspaceId));
      // An answer this app cannot read will not become readable by asking again.
      if (api.code === "cloud_workspace_invalid_response") return this.setState({ state: "updateRequired" });
      // The service or the network: try again. A refusal (no access, stopped
      // meanwhile, signed out) is an answer: wait for the list to say otherwise.
      if (api.unreachable) this.retry(`api:${api.code}`);
      else this.setState({ state: "stopped" });
      return;
    }
    if (generation !== this.generation || !this.running) return;
    // A new pairing is asked for once. The server answers the ask by issuing
    // the attachment again, which then waits for the runtime, and it issues a
    // ready one again every time it is asked: asking on each poll would never
    // see it ready (`still_refreshing` in the desktop's client).
    this.refreshPairing = false;
    if (attachment.state !== "ready" || !attachment.pairingCode) {
      // Each ask counts as activity on the server, so they grow apart and end.
      this.waits += 1;
      if (this.waits > MAX_WAITS) return this.giveUp();
      this.issue = null;
      this.setState({ state: "waitingForRuntime" });
      this.later(Math.min(WAITING_POLL_MAX_MS, Math.round(WAITING_POLL_MS * 1.5 ** (this.waits - 1))), () => void this.attach());
      return;
    }
    this.waits = 0;
    const ticket = attachment.attachTicket ?? null;
    let offer: PairingOffer;
    try {
      offer = parsePairingCodeOrThrow(attachment.pairingCode, () => this.now());
      // A phone attaches with session scope and proves who it is; anything else is not this API's offer.
      if (!offer.relay || offer.scope !== "session" || offer.identityMode !== "authenticate") throw new Error("offer");
    } catch {
      // A resume credential needs no fresh invite: the relay and key of the offer already held still stand.
      if (!this.resumeToken || !this.offer) {
        this.issue = { kind: "protocol", message: "The workspace's pairing offer could not be read." };
        this.refreshPairing = true;
        this.retry("offer");
        return;
      }
      offer = this.offer;
    }
    if (ticket && ticket.expiresAt - this.now() < TICKET_MARGIN_MS) {
      // Too close to its expiry (by the server's clock) to finish a handshake with: ask again, after a pause like any other failure.
      this.issue = { kind: "protocol", message: "The workspace's attach ticket had expired." };
      this.retry("ticket");
      return;
    }
    // The same runtime key means the resume credential installed earlier is still its own.
    const resume = this.resumeToken && this.offer && this.offer.publicKeyB64 === offer.publicKeyB64 ? this.resumeToken : null;
    if (!resume) this.resumeToken = null;
    this.offer = offer;
    this.connect(generation, offer, ticket, resume);
  }

  private connect(generation: number, offer: PairingOffer, ticket: AttachTicket | null, resume: string | null): void {
    const relay = offer.relay!;
    this.setState({ state: "connecting", attempt: this.attempt });
    const session = MobileE2EESession.create({ desktopPublicKeyB64: offer.publicKeyB64, transport: "relay", relayHostId: relay.relayHostId, random: this.options.random ?? secureRandom });
    const url = new URL(relay.cellUrl);
    url.protocol = "wss:";
    url.pathname = `/v1/connect/${encodeURIComponent(relay.relayHostId)}`;
    const socket = (this.options.createSocket ?? ((target: string) => new WebSocket(target) as unknown as SocketLike))(url.toString());
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    this.session = session;
    let phase: "relay" | "ready" | "auth" | "open" = "relay";
    const stale = () => generation !== this.generation || this.socket !== socket;
    const fail = (problem: CloudLinkProblem, code: number | null) => {
      if (stale()) return;
      this.issue = problem;
      this.dropSocket();
      this.closed(code);
    };
    this.handshakeTimer = setTimeout(() => fail({ kind: "protocol", message: "The workspace did not answer in time." }, null), HANDSHAKE_TIMEOUT_MS);
    socket.onopen = () => {
      if (stale()) return;
      const credential = resume ?? relay.inviteToken;
      socket.send(JSON.stringify(ticket ? { type: "relay-auth", v: 2, mode: "connect", credential, attachTicket: ticket.token } : { type: "relay-auth", v: 1, mode: "connect", credential }));
    };
    socket.onerror = () => fail({ kind: "relay", code: null }, null);
    socket.onclose = (event) => fail({ kind: "relay", code: event.code ?? null }, event.code ?? null);
    socket.onmessage = (event) => {
      if (stale()) return;
      try {
        if (phase === "relay") {
          const hello = RelayPhoneHelloSchema.safeParse(JSON.parse(String(event.data)));
          if (!hello.success) throw new Error("The relay sent no hello.");
          if (!hello.data.ok) return fail({ kind: "relay", code: hello.data.code }, hello.data.code);
          if (hello.data.credentialKind !== (resume ? "resume" : "invite")) throw new Error("The relay accepted a different credential.");
          phase = "ready";
          socket.send(JSON.stringify(session.hello));
          return;
        }
        if (phase === "ready") {
          if (typeof event.data !== "string" || !session.acceptReady(JSON.parse(event.data))) throw new Error("The workspace's key did not match its offer.");
          phase = "auth";
          socket.send(session.sealText(JSON.stringify({ type: "e2ee_auth", v: 2, transcriptHashB64: session.transcriptHashB64, deviceToken: offer.deviceToken })));
          return;
        }
        if (typeof event.data !== "string") return; // The phone asks for nothing binary.
        const text = session.openText(event.data);
        if (text === null) throw new Error("An encrypted frame was out of order.");
        const value: unknown = JSON.parse(text);
        if (phase === "auth") {
          const record = value as { type?: unknown; transcriptHashB64?: unknown };
          if (record.type !== "e2ee_authenticated" || record.transcriptHashB64 !== session.transcriptHashB64) throw new Error("The workspace did not authenticate this device.");
          phase = "open";
          void this.establish(generation, ticket, !resume).catch((error: unknown) => fail({ kind: "protocol", message: error instanceof Error ? error.message : String(error) }, error instanceof GenerationMismatch ? 4101 : null));
          return;
        }
        this.receive(value);
      } catch (error) {
        fail({ kind: "protocol", message: error instanceof Error ? error.message : String(error) }, null);
      }
    };
  }

  /** Install a resume credential on an invite connection, then negotiate `rpc.hello` and check the generation against the ticket. */
  private async establish(generation: number, ticket: AttachTicket | null, invited: boolean): Promise<void> {
    if (invited) {
      const token = b64((this.options.random ?? secureRandom).bytes(32));
      try {
        await this.call("pairing.provisionRelay", { reqId: `resume-${b64((this.options.random ?? secureRandom).bytes(16))}`, newResumeTokenHash: b64(sha256(new TextEncoder().encode(token))) });
        this.resumeToken = token;
      } catch {
        // Still usable now; the next reconnect asks for a new pairing.
        this.resumeToken = null;
      }
    }
    const hello = (await this.call("rpc.hello", { protocol: WORKSPACE_PROTOCOL, client: { app: "terminalx-mobile", version: this.options.appVersion }, want: [...PHONE_CAPABILITIES] })) as {
      runtime?: { version?: unknown; runtimeGeneration?: unknown; epoch?: unknown };
      capabilities?: unknown;
      authority?: unknown;
      you?: unknown;
    };
    if (generation !== this.generation) return;
    const runtimeGeneration = typeof hello.runtime?.runtimeGeneration === "number" ? hello.runtime.runtimeGeneration : 0;
    // Defence in depth behind the relay's own fence: an older runtime's answer is not this attachment's.
    if (ticket && runtimeGeneration !== ticket.runtimeGeneration) throw new GenerationMismatch();
    // The API never gives a phone runtime scope; a runtime that says otherwise is not believed. One too old to say is taken at the API's word.
    if (hello.authority !== undefined && hello.authority !== "participate") throw new Error("The workspace granted a phone more than it may hold.");
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    // Connecting is not yet success: a connection that authenticates and then
    // drops, again and again, must back off and give up like any other
    // failure (every reconnect is an `open`, which counts as activity on the
    // server). The count starts over only once it has stayed up for a while.
    const socket = this.socket;
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      if (this.socket === socket && this.current.state === "connected") this.attempt = 0;
    }, STABLE_AFTER_MS);
    this.issue = null;
    const you = hello.you && typeof hello.you === "object" ? (hello.you as WorkspaceYou) : undefined;
    this.setState({
      state: "connected",
      runtimeGeneration,
      runtimeEpoch: typeof hello.runtime?.epoch === "string" ? hello.runtime.epoch : undefined,
      runtimeVersion: typeof hello.runtime?.version === "string" ? hello.runtime.version : "",
      capabilities: Array.isArray(hello.capabilities) ? hello.capabilities.filter((item): item is string => typeof item === "string") : [],
      authority: "participate",
      ...(you ? { you } : {}),
    });
  }

  private call(method: string, params: unknown): Promise<unknown> {
    const socket = this.socket;
    const session = this.session;
    if (!socket || !session) return Promise.reject(new Error("not connected"));
    const id = `link-${++this.calls}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      socket.send(session.sealText(JSON.stringify({ id, method, params })));
    });
  }

  private receive(value: unknown): void {
    const record = value as { id?: unknown; ok?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
    if (typeof record?.id === "string" && this.pending.has(record.id)) {
      const waiting = this.pending.get(record.id)!;
      this.pending.delete(record.id);
      if (record.ok === true) waiting.resolve(record.result);
      else waiting.reject(new Error(`${String(record.error?.code ?? "refused")}`));
      return;
    }
    for (const listener of [...this.messages]) listener(value);
  }

  /** The socket went away: what its close code asks for (`remote/protocol.rs`, `close_action`). */
  private closed(code: number | null): void {
    if (!this.running) return;
    if (code === 4103) {
      // The runtime speaks a newer protocol: only an app update helps.
      this.setState({ state: "updateRequired" });
      return;
    }
    if (code === 4401) {
      // The relay refused the credential itself: it is gone, ask for a new pairing.
      this.resumeToken = null;
      this.refreshPairing = true;
    }
    // 4100/4404 (not ready), 4101 (older generation), 4102 (ticket), 4409 (another cell) and anything else all go back through `open`, which answers with what is current.
    if (!this.resumeToken) this.refreshPairing = true;
    this.retry(code === null ? "closed" : `relay:${code}`);
  }

  /** The server's clock where the API knows it, so a phone whose clock is off still judges expiry right. */
  private now(): number {
    return this.options.now?.() ?? this.options.api.serverNow?.() ?? Date.now();
  }

  private giveUp(): void {
    this.clearTimer();
    this.issue = { kind: "gave-up" };
    this.setState({ state: "stopped" });
  }

  private retry(reason: string): void {
    if (!this.running) return;
    this.attempt += 1;
    // A phone left on this screen must not ask forever: every ask is activity that keeps the workspace from idling.
    if (this.attempt > MAX_ATTEMPTS) return this.giveUp();
    const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** Math.min(this.attempt - 1, 10));
    // Jitter, so many phones do not return at the same instant.
    const jitter = (this.options.random ?? secureRandom).bytes(1)[0]! / 255;
    const retryInMs = Math.round(ceiling / 2 + (ceiling / 2) * jitter);
    this.setState({ state: "reconnecting", attempt: this.attempt, reason, retryInMs });
    this.later(retryInMs, () => void this.attach());
  }

  private later(ms: number, run: () => void): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      run();
    }, ms);
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private dropSocket(): void {
    this.generation += 1;
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = null;
    if (this.handshakeTimer) clearTimeout(this.handshakeTimer);
    this.handshakeTimer = null;
    const socket = this.socket;
    this.socket = null;
    this.session = null;
    for (const waiting of this.pending.values()) waiting.reject(new Error("closed"));
    this.pending.clear();
    if (socket) {
      socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
      try {
        socket.close();
      } catch {
        /* already closed */
      }
    }
  }

  private setState(state: WorkspaceConnectionState): void {
    this.current = state;
    for (const listener of [...this.states]) listener(state);
  }
}

class GenerationMismatch extends Error {
  constructor() {
    super("The workspace runtime was replaced since this attachment was issued.");
  }
}
