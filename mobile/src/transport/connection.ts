import { directEndpoints } from "./direct-endpoints";
import { z } from "zod";
import { accountPairedHostIds, isCurrentPairingInstance, pairingInstance, revokePairingInstance, type SupportPairing } from "../store/pairing-instance";
import type { ReportEvent, ReportWindow } from "@terminalx/portable/supportReports";
import type { RpcCallResult } from "@terminalx/portable/rpc";
import { canonicalRelayCellUrl, PairingGetEndpointsResultSchema, RECONNECT_DELAYS_MS, RECONNECT_TRICKLE_MS } from "../pairing/contracts";
import { updateStoredHost, writeHostCredential, type HostCredential, type StoredHost } from "../store/hosts";
import { hostDisplayName } from "../store/host-name";
import { CredentialRefusedError, RelayClient, RelayOuterError, type RelayEvent } from "./relay-client";
import { closeDetail, ConnectionAttemptError, connectionProblem, decisiveProblem, pathProblem, type ConnectionProblem } from "./connection-errors";
import { PHONE_CLOSE, type PhoneCloseCode } from "./phone-close";
import { describeDevice, type DeviceDescription } from "./device-describe";
import { loadOrCreateE2EESecretKey } from "./e2ee-keypair";
import { applyResumeConfirmation } from "./credential-confirmation";
import { rotateCredentialIfNeeded } from "./credential-rotation";
import type { PhoneNetwork } from "./network";

/**
 * `disconnected-on-mac`: the person chose Disconnect for this phone on the Mac
 * (`pairing.disconnected`). The pairing stays, and nothing reconnects until
 * the person reconnects from the phone.
 */
export type ConnectionStage = "idle" | "connecting" | "connected" | "reconnecting" | "cant-connect" | "unreachable" | "disconnected-on-mac";
export const supportConnectionStages = ["connecting", "connected", "disconnected-on-mac", "attempt-failed", "connection-lost"] as const;
export const supportConnectionClassifications = ["direct", "relay", "pairing-invalid", "mac-offline", "dropped", "reconnecting", "network", "too-large", "no-answer", "unknown"] as const;
type ReportFields = {
  kind: typeof supportConnectionStages[number];
  classification?: typeof supportConnectionClassifications[number];
};

export interface ConnectionLogEntry { id: string; at: number; level: "info" | "success" | "warning" | "error"; message: string; detail?: string }

// Typed annotations on existing connection-log entries. Ownership and report
// fields never enter the persisted display log or outlive its in-memory entry.
export const CONNECTION_LOG_CAPACITY = 200;
const reportFields = new WeakMap<ConnectionLogEntry, ReportFields & SupportPairing & { owner: string }>();

export function scopedConnectionSnapshot(logs: readonly ConnectionLogEntry[], owner: string, hosts: readonly StoredHost[], { from, to }: ReportWindow) {
  const permitted = accountPairedHostIds(hosts, owner);
  if (!permitted.size) return { events: "unavailable" as const, pairings: [] };
  const contributors = new Map<string, SupportPairing>();
  let retainedSince: number | undefined;
  const events = logs.flatMap((entry) => {
    const fields = reportFields.get(entry);
    if (!fields || fields.owner !== owner || !permitted.has(fields.hostId) ||
        !isCurrentPairingInstance(fields) || entry.at < from || entry.at > to) return [];
    contributors.set(fields.hostId, { hostId: fields.hostId, instance: fields.instance });
    // The shared log may have dropped events at the same millisecond. Only
    // authorized events can contribute to the conservative coverage boundary.
    retainedSince = Math.min(retainedSince ?? Infinity, entry.at + 1);
    const event: ReportEvent = { at: entry.at, kind: fields.kind, classification: fields.classification };
    return [event];
  });
  return { events, retainedSince, pairings: [...contributors.values()] };
}

const resolvedSchema = z.object({ v: z.literal(1), cellUrl: z.string().refine(canonicalRelayCellUrl), assignmentEpoch: z.number().int().nonnegative(), leaseExpiresAt: z.number().int().nonnegative() }).strict();

/** After a return to the foreground, a reconnect is not shown for this long: most finish sooner and nobody needs to see them. */
export const RESUME_QUIET_MS = 1_000;
/** How long the connection kept from before the background gets to answer before it is taken for dead. */
export const RESUME_PROBE_MS = 1_500;
/** A request made right after returning waits this long for the reconnect instead of failing at once. */
export const RESUME_REQUEST_WAIT_MS = 5_000;
/**
 * Once every relay path has failed, a LAN path that has not opened a socket
 * gets this much longer, not the rest of its 15 s handshake timeout: on mobile
 * data a LAN address never answers, and the relay's refusal says why (#666).
 */
export const DIRECT_GRACE_MS = 3_000;
/** A connection lost this soon after connecting waits before it reconnects, longer each time it happens again. */
export const FLAP_WINDOW_MS = 5_000;
export const FLAP_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000] as const;
/** Relay close codes a phone can be given, in words, where the number alone tells a person nothing. */
const RELAY_REFUSALS: Partial<Record<number, string>> = { 4404: "the computer is not connected to Relay" };

/**
 * The connection to a paired Mac.
 *
 * Going to the home screen and back (PRO-50). The OS suspends the app in the
 * background and the socket usually dies there, sometimes without this side
 * hearing of it. So:
 *
 * - `background()`: nothing is torn down (the socket lives for as long as
 *   the OS lets it), but nothing is attempted either: no address probes, no
 *   reconnect loop spinning unseen. A connection lost in the background is
 *   only noted.
 * - `foreground()`: the connection kept is asked one quick question; if it
 *   answers, nothing happened. If it does not, or it was lost, one fresh
 *   connect starts at once, to the same Mac with the same pairing.
 * - What the app is told (`onStage`) stays "connected" through that for up
 *   to a second, so a brief absence shows no disconnected screen; after that
 *   it says "reconnecting" like any other loss. Requests made meanwhile wait
 *   for the reconnect instead of failing.
 *
 * Every cycle closes what it replaces: there is one client and one loop,
 * however often the app comes and goes.
 */
export class HostConnection {
  private backgrounded = false;
  private lostWhileAway = false;
  private shown: ConnectionStage = "idle";
  private quiet: { timer: ReturnType<typeof setTimeout>; pending: [ConnectionStage, number] | null } | null = null;
  private resumeDeadline = 0;
  private connectedWaiters = new Set<() => void>();
  private connectedListeners = new Set<(kind: "new" | "resumed") => void>();
  private client: RelayClient | null = null;
  private generation = 0;
  /** Why the last generation ended, for the attempt it cut short. */
  private cancelReason = "";
  private network: PhoneNetwork | undefined;
  /** Connections in a row that were lost within FLAP_WINDOW_MS of connecting. */
  private flaps = 0;
  /** The generation whose connect attempt is under way, between reconnect delays. */
  private attempting: number | null = null;
  /** Ends the reconnect delay being waited out, for `retryNow`. */
  private skipDelay: (() => void) | null = null;
  private pendingClients = new Set<RelayClient>();
  private refreshTimer: ReturnType<typeof setInterval> | undefined;
  private active: { host: StoredHost; credential: HostCredential; pairing: symbol } | null = null;
  private eventListeners = new Set<(event: RelayEvent) => void>();
  private stageListeners = new Set<(stage: ConnectionStage, attempt: number) => void>();
  private logListeners = new Set<(entry: ConnectionLogEntry) => void>();
  private refusedListeners = new Set<(hostId: string, transport: "direct" | "relay") => void>();
  private refusedMethods = new Set<string>();
  private streamCounter = 0;
  private streams = new Map<number, { method: string; params: unknown; deliver: (result: unknown) => void; detach?: () => void }>();
  /** The Mac disconnected this phone (`pairing.disconnected`): no reconnect of any kind until the person asks for one. */
  private heldByMac = false;

  /** `device`: this phone, told to the Mac on every connection (`device.describe`). */
  constructor(private readonly device: DeviceDescription | null = null) {}

  /** Connect to a computer the person chose. It clears a disconnect made on the Mac. */
  start(host: StoredHost, credential: HostCredential): void {
    this.stop("another connection started");
    this.flaps = 0;
    this.active = { host, credential, pairing: pairingInstance(host.id) };
    this.releaseHold();
    const generation = this.generation;
    void this.connectLoop(generation);
  }

  stop(reason = "disconnected"): void {
    this.heldByMac = false;
    this.backgrounded = false;
    this.lostWhileAway = false;
    this.resumeDeadline = 0;
    this.cancel(reason);
    this.skipDelay?.();
    clearInterval(this.refreshTimer);
    for (const client of this.pendingClients) client.close();
    this.pendingClients.clear();
    this.active = null;
    this.client?.close();
    this.client = null;
    for (const stream of this.streams.values()) stream.detach?.();
    this.streams.clear();
    this.emitStage("idle", 0);
  }

  /**
   * Drop the connection and make it again. After a disconnect on the Mac only
   * the person can do that: `byPerson` is true for a tap (Reconnect, Retry,
   * choosing the computer again), false for what the app does by itself.
   */
  restart(reason = "restarted", byPerson = false, closeCode: PhoneCloseCode = PHONE_CLOSE.closed): void {
    const active = this.active;
    if (!active) return;
    if (this.heldByMac && !byPerson) return;
    this.heldByMac = false;
    if (byPerson) this.releaseHold();
    this.cancel(reason);
    this.skipDelay?.();
    clearInterval(this.refreshTimer);
    for (const client of this.pendingClients) client.close();
    this.pendingClients.clear();
    this.client?.close(closeCode);
    this.client = null;
    const generation = this.generation;
    void this.connectLoop(generation);
  }

  /** The app left the foreground. See the class comment. */
  background(): void {
    if (!this.active || this.backgrounded) return;
    this.backgrounded = true;
    clearInterval(this.refreshTimer);
    this.refreshTimer = undefined;
    if (!this.client) {
      // It was already reconnecting: that stops too, and starts fresh on return.
      this.cancel("the app went to the background");
      for (const client of this.pendingClients) client.close();
      this.pendingClients.clear();
      this.lostWhileAway = true;
    }
  }

  /**
   * The app is in the foreground again. False when it had not been told of a
   * background (nothing to resume; the caller decides what to do).
   */
  foreground(): boolean {
    if (!this.backgrounded) return false;
    this.backgrounded = false;
    if (!this.active) return true;
    // A session that looked live keeps looking live while this sorts itself out.
    if (this.shown === "connected") this.beginQuiet();
    const client = this.client;
    const lost = this.lostWhileAway || !client;
    this.lostWhileAway = false;
    if (lost) {
      this.reconnectNow("the connection was lost in the background");
      return true;
    }
    const generation = this.generation;
    void client.request("pairing.getEndpoints", {}, RESUME_PROBE_MS).then(
      () => {
        if (generation !== this.generation || this.client !== client || this.backgrounded) return;
        // Still there: carry on as if nothing happened, and let what is on screen catch up on what it missed.
        this.endQuiet(false);
        clearInterval(this.refreshTimer);
        this.refreshTimer = setInterval(() => void this.refreshEndpoints(client, generation), 30_000);
        for (const listener of this.connectedListeners) listener("resumed");
      },
      () => {
        if (generation !== this.generation || this.client !== client || this.backgrounded) return;
        // The generation is retired before the client closes (#1375): its
        // disconnect listener would otherwise take this for a lost connection.
        this.reconnectNow("the connection from before the background did not answer", PHONE_CLOSE.probeTimeout);
        // A Mac that holds this phone disconnected keeps it from restarting; the dead client still goes.
        if (this.client === client) client.close(PHONE_CLOSE.probeTimeout);
      },
    );
    return true;
  }

  /**
   * The phone's network changed. A path chosen on the old one can be dead
   * without a word (a LAN address after leaving the Wi-Fi), and a better one
   * can now exist (LAN after joining it), so the paths are raced again at once.
   * Like a return from the background, a reconnect that is quick shows nothing.
   */
  networkChanged(network: PhoneNetwork): void {
    const previous = this.network;
    this.network = network;
    if (!network.online || !this.active || this.backgrounded) return;
    if (!previous || previous.key === network.key) {
      if (!this.client && !this.heldByMac) this.retryNow();
      return;
    }
    if (!previous.online) this.flaps = 0;
    this.log("info", "Network changed", `${previous.label} → ${network.label}`);
    if (this.shown === "connected") this.beginQuiet();
    this.reconnectNow("the network changed");
  }

  /** Whether the Mac disconnected this phone and it waits for the person to reconnect. */
  disconnectedOnMac(): boolean {
    return this.heldByMac;
  }

  /** Each time a connection is up and usable (the first, a reconnect, a return from the background): time to read what was missed. */
  onConnected(listener: (kind: "new" | "resumed") => void): () => void {
    this.connectedListeners.add(listener);
    return () => this.connectedListeners.delete(listener);
  }

  /** The path the usable connection runs over; null while there is none. */
  /** Scope an answer to the pairing active when the person pressed. */
  activeHostId(): string | undefined { return this.active?.host.id; }

  transport(): "direct" | "relay" | null {
    return this.client?.getTransport() ?? null;
  }

  /** Whether the Mac on the usable connection reassembles fragments; false while there is none. */
  reassemblesFragments(): Promise<boolean> {
    return this.client?.reassemblesFragments() ?? Promise.resolve(false);
  }

  /**
   * Someone asked to try again (#670): the next connect attempt starts now
   * instead of after the reconnect delay. A usable connection, or an attempt
   * already under way, is left alone; so is one lost in the background, which
   * is taken up again on return.
   */
  retryNow(): void {
    if (!this.active || this.client || this.backgrounded) return;
    if (this.heldByMac) return this.restart("reconnect was chosen after a disconnect on the computer", true);
    if (this.skipDelay) this.skipDelay();
    else if (this.attempting !== this.generation) this.restart();
  }

  private reconnectNow(reason: string, closeCode?: PhoneCloseCode): void {
    this.resumeDeadline = Date.now() + RESUME_REQUEST_WAIT_MS;
    this.restart(reason, false, closeCode);
  }

  /** Ends the current generation: its loop and race stop at their next check, and say why. */
  private cancel(reason: string): void {
    this.generation++;
    this.cancelReason = reason;
  }

  private beginQuiet(): void {
    if (this.quiet) clearTimeout(this.quiet.timer);
    const quiet = { timer: setTimeout(() => this.endQuiet(true), RESUME_QUIET_MS), pending: null as [ConnectionStage, number] | null };
    this.quiet = quiet;
  }

  private endQuiet(show: boolean): void {
    const quiet = this.quiet;
    if (!quiet) return;
    clearTimeout(quiet.timer);
    this.quiet = null;
    if (show && quiet.pending) this.present(...quiet.pending);
  }

  /**
   * Waits up to `milliseconds` (as long as a request made right after a
   * return from the background does, unless said) for a usable connection while one is being
   * made; true once there is one. Nothing waits while no Mac is chosen, or
   * while the Mac holds this phone disconnected: no connection is coming.
   */
  async awaitConnected(milliseconds: number = RESUME_REQUEST_WAIT_MS): Promise<boolean> {
    if (this.client) return true;
    if (!this.active || this.heldByMac || milliseconds <= 0) return false;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.connectedWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, milliseconds);
      this.connectedWaiters.add(done);
    });
    return this.client !== null;
  }

  async request<T>(method: string, params?: unknown): Promise<RpcCallResult<T>> {
    // Just back from the background and reconnecting: wait for it rather than fail what the person just did.
    if (!this.client && Date.now() < this.resumeDeadline) await this.awaitConnected(this.resumeDeadline - Date.now());
    if (!this.client) throw new Error("Host is disconnected");
    return this.client.request<T>(method, params).then((result) => {
      if (!result.ok && !this.refusedMethods.has(method)) {
        this.refusedMethods.add(method);
        this.log("warning", "Host refused a method", `${method}: ${result.refusal.code} · ${safeError(result.refusal.message)}`);
      }
      return result;
    });
  }

  reportError(message: string, detail: unknown): void {
    this.log("error", message, safeError(detail));
  }

  /** An entry from elsewhere in the app (a failed resume, #1290), into the same log; its detail is redacted like any other. */
  note(level: ConnectionLogEntry["level"], message: string, detail?: string): void {
    this.log(level, message, detail ? safeError(detail) : undefined);
  }

  onEvent(listener: (event: RelayEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }

  subscribe(method: string, params: unknown, listener: (result: unknown) => void): () => void {
    const id = ++this.streamCounter;
    const deliver = (result: unknown) => {
      if (isStreamRefusal(result) && !this.refusedMethods.has(method)) {
        this.refusedMethods.add(method);
        this.log("warning", "Host refused a method", `${method}: ${result.error.code}`);
      }
      listener(result);
    };
    const stream = { method, params, deliver, ...(this.client ? { detach: this.client.subscribeStream(method, params, deliver) } : {}) };
    this.streams.set(id, stream);
    return () => {
      this.streams.get(id)?.detach?.();
      this.streams.delete(id);
    };
  }

  onStage(listener: (stage: ConnectionStage, attempt: number) => void): () => void {
    this.stageListeners.add(listener);
    return () => this.stageListeners.delete(listener);
  }

  onLog(listener: (entry: ConnectionLogEntry) => void): () => void {
    this.logListeners.add(listener);
    return () => this.logListeners.delete(listener);
  }

  /** Fires when the relay or pinned computer authoritatively refuses this pairing's credential (4401). */
  onRefused(listener: (hostId: string, transport: "direct" | "relay") => void): () => void {
    this.refusedListeners.add(listener);
    return () => this.refusedListeners.delete(listener);
  }

  private async connectLoop(generation: number, firstDelay = 0): Promise<void> {
    let attempt = 0;
    while (this.active && generation === this.generation) {
      this.emitStage(attempt === 0 ? "connecting" : attempt >= 12 ? "unreachable" : attempt >= 3 ? "cant-connect" : "reconnecting", attempt);
      const delay = attempt === 0 ? firstDelay : attempt > 12 ? RECONNECT_TRICKLE_MS : RECONNECT_DELAYS_MS[Math.min(attempt - 1, RECONNECT_DELAYS_MS.length - 1)]!;
      if (delay) await this.delay(delay);
      if (!this.active || generation !== this.generation) return;
      this.attempting = generation;
      try {
        await this.connectOnce(generation);
        return;
      } catch (error) {
        if (generation !== this.generation) {
          // An attempt cut short says so: otherwise it reads as one that never ended (#666).
          this.log("info", "Connection attempt cancelled", this.cancelReason);
          return;
        }
        this.log("warning", "Connection attempt failed", safeError(error), { kind: "attempt-failed", classification: connectionProblem(error) ?? "unknown" });
        attempt++;
      } finally {
        if (this.attempting === generation) this.attempting = null;
      }
    }
  }

  /** A reconnect delay that `retryNow` can cut short. */
  private delay(milliseconds: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (this.skipDelay === done) this.skipDelay = null;
        resolve();
      };
      const timer = setTimeout(done, milliseconds);
      this.skipDelay = done;
    });
  }

  private async connectOnce(generation: number): Promise<void> {
    const cancelled = () => new Error("Connection attempt cancelled");
    if (!this.active) throw cancelled();
    const { host: storedHost, credential, pairing } = this.active;
    // Pinned here: a refusal ends the pairing this attempt was made for, even
    // if the person has chosen another computer or paired again meanwhile.
    const contributing: SupportPairing = { hostId: storedHost.id, instance: pairing };
    const started = performance.now();
    const clientSecretKey = await loadOrCreateE2EESecretKey();
    if (generation !== this.generation || !this.active) throw cancelled();
    const clients = new Set<RelayClient>();
    const handshakeStarts = new Map<RelayClient, number>();
    const connect = async (client: RelayClient) => {
      clients.add(client);
      this.pendingClients.add(client);
      const unwatch = client.subscribeState((state) => {
        if (state === "handshaking") handshakeStarts.set(client, performance.now());
      });
      try { await client.connect(); } finally { unwatch(); }
    };
    let raceFinished = false;
    // Each path's failure is logged as it happens, while the race it belongs to is still on.
    const racing = () => !raceFinished && generation === this.generation;
    const resumable = storedHost.relay && credential.current
      ? [credential.current, ...(credential.grace && credential.grace.expiresAt > Date.now() ? [credential.grace] : [])]
      : [];
    let relayPending = resumable.length;
    let relayRefused!: () => void;
    // Never settles when there is no relay path: LAN-only pairings wait for their own timeouts.
    const relayAllFailed = new Promise<void>((resolve) => { relayRefused = resolve; });
    const openDirect = async (endpoint: string): Promise<ConnectionCandidate> => {
      const client = new RelayClient({ transport: "direct", endpoint, deviceToken: credential.deviceToken, desktopPublicKeyB64: storedHost.publicKeyB64, clientSecretKey });
      const connecting = connect(client);
      const graceMs = this.network?.label === "cellular" && isLanOnlyDirectEndpoint(endpoint) ? 0 : DIRECT_GRACE_MS;
      const abandoned = relayAllFailed.then(() => (graceMs > 0 ? wait(graceMs) : Promise.resolve())).then(() => {
        if (!handshakeStarts.has(client)) {
          throw new Error(graceMs > 0 ? `no answer ${graceMs / 1_000} s after Relay failed` : "unreachable on cellular after Relay failed");
        }
        return connecting;
      });
      try { await Promise.race([connecting, abandoned]); } catch (error) {
        this.refusedBy(contributing, error, "direct");
        client.close();
        const reason = `${redactEndpoint(endpoint)}: ${safeError(error)}`;
        if (racing()) this.log("info", "Direct path failed", reason);
        throw new ConnectionAttemptError(reason, pathProblem(error));
      }
      return { client, host: { ...storedHost, endpoint }, path: "direct" };
    };
    this.log("info", "Trying connection paths", [
      ...directEndpoints(storedHost).map(redactEndpoint),
      ...(resumable.length ? [redactEndpoint(storedHost.relay!.cellUrl)] : []),
    ].join(" · "), { kind: "connecting" });
    const attempts: Promise<ConnectionCandidate>[] = directEndpoints(storedHost).map(openDirect);
    for (const resume of resumable) {
      attempts.push((async (): Promise<ConnectionCandidate> => {
        try {
          const host = await resolveRelay({ ...storedHost, relay: storedHost.relay! }, resume.token).catch((error: unknown) => {
            if (racing()) this.log("warning", "Relay director unavailable", `${safeError(error)} · trying the saved relay cell`);
            return storedHost;
          });
          if (!racing()) throw cancelled();
          if (!host.relay) throw new Error("Relay endpoint unavailable");
          const client = new RelayClient({ relay: host.relay, credential: resume.token, credentialKind: "resume", credentialVersion: resume.version, deviceToken: credential.deviceToken, desktopPublicKeyB64: host.publicKeyB64, clientSecretKey });
          this.log("info", "Opening encrypted relay", redactEndpoint(host.relay.cellUrl));
          try { await connect(client); } catch (error) {
            // A grace credential refused after a rotation says nothing about the pairing.
            if (resume === credential.current) this.refusedBy(contributing, error, "relay");
            client.close();
            throw new ConnectionAttemptError(`${redactEndpoint(host.relay.cellUrl)}: ${relayError(error)}`, pathProblem(error, resume === credential.current));
          }
          return { client, host, path: "relay", resumeVersion: resume.version };
        } catch (error) {
          // Shown on the connection card at once, while LAN paths are still pending.
          if (racing()) this.log("warning", "Relay path failed", safeError(error));
          if (--relayPending === 0) relayRefused();
          throw error;
        }
      })());
    }
    let winner!: ConnectionCandidate;
    try { winner = await firstCandidate(attempts); } finally {
      raceFinished = true;
      for (const client of clients) {
        this.pendingClients.delete(client);
        if (client !== winner?.client) client.close();
      }
    }
    if (generation !== this.generation || !this.active) {
      winner.client.close();
      throw cancelled();
    }
    const { client, host } = winner;
    const handshake = handshakeStarts.get(client);
    // Transport includes key lookup, route resolution and opening the winning path.
    const timing = handshake === undefined ? "" : ` · transport ${Math.round(handshake - started)} ms · handshake ${Math.round(performance.now() - handshake)} ms`;
    this.client = client;
    client.subscribe((event) => {
      if (event.method === "pairing.disconnected" && generation === this.generation && this.client === client) this.holdForMac(event.params);
      for (const listener of this.eventListeners) listener(event);
    });
    for (const stream of this.streams.values()) {
      stream.detach?.();
      stream.detach = client.subscribeStream(stream.method, stream.params, stream.deliver);
    }
    let wasConnected = false;
    let connectedAt = 0;
    client.subscribeState((state, cause) => {
      if (generation !== this.generation) return;
      if (state === "connected") {
        wasConnected = true;
        connectedAt = Date.now();
        this.emitStage("connected", 0);
        this.log("success", "Connected", `${hostDisplayName(host)} · ${winner.path} · ${redactEndpoint(winner.path === "direct" ? host.endpoint : host.relay!.cellUrl)}${timing}`, { kind: "connected", classification: winner.path });
      } else if (state === "disconnected" && wasConnected) {
        this.refusedBy(contributing, cause, winner.path);
        clearInterval(this.refreshTimer);
        this.client = null;
        if (this.heldByMac) {
          this.log("info", "Disconnected on the computer", `${hostDisplayName(host)} · reconnect from this phone to connect again`, { kind: "disconnected-on-mac" });
          this.emitStage("disconnected-on-mac", 0);
          return;
        }
        // A Mac that accepts and then drops every connection would otherwise be
        // retried at once, in a loop that fills the log (#666).
        this.flaps = Date.now() - connectedAt < FLAP_WINDOW_MS ? this.flaps + 1 : 0;
        if (this.backgrounded) {
          // Lost while away: noted, and taken up again on return. Nothing is tried, or shown, from the background.
          this.lostWhileAway = true;
          return;
        }
        const delay = this.flaps ? FLAP_DELAYS_MS[Math.min(this.flaps, FLAP_DELAYS_MS.length) - 1]! : 0;
        // The close code and reason are what tell a relay rejection from the phone's own network (#670).
        const lost = `${hostDisplayName(host)} · ${winner.path} · ${cause ? safeError(cause) : "no cause"}`;
        this.log("warning", "Connection lost", delay ? `${lost} · reconnecting in ${delay / 1_000} s` : lost, { kind: "connection-lost", classification: connectionProblem(cause) ?? "unknown" });
        void this.connectLoop(generation, delay);
      }
    });
    const confirmation = client.getResumeConfirmation();
    const confirmedCredential = confirmation && winner.resumeVersion && this.active.credential.current
      ? applyResumeConfirmation({ ...this.active.credential, current: this.active.credential.current }, winner.resumeVersion, confirmation)
      : this.active.credential;
    if (confirmedCredential !== this.active.credential) await writeHostCredential(host.id, confirmedCredential).catch(() => undefined);
    const { disconnectedOnMacAt: _held, ...reachedHost } = host;
    const connectedHost = { ...reachedHost, lastConnectedAt: Date.now() };
    await updateStoredHost(connectedHost).catch(() => undefined);
    if (generation !== this.generation || !this.active || this.client !== client) return;
    this.active.host = connectedHost;
    this.active.credential = confirmedCredential;
    // The Mac shows this phone by name (docs/PAIRING-APPROVAL.md); an older Mac refuses, and nothing changes.
    void describeDevice(client, this.device);
    const refresh = () => this.refreshEndpoints(client, generation);
    void refresh();
    clearInterval(this.refreshTimer);
    if (!this.backgrounded) this.refreshTimer = setInterval(() => void refresh(), 30_000);
    for (const listener of this.connectedListeners) listener("new");
    if (winner.path === "relay" && connectedHost.relay && confirmedCredential.current) {
      void rotateCredentialIfNeeded({ client, host: connectedHost, credential: confirmedCredential }).then((rotated) => {
        if (generation === this.generation && this.active && this.client === client) this.active.credential = rotated.credential;
      }).catch((error: unknown) => this.log("warning", "Credential rotation deferred", safeError(error)));
    }
  }

  /**
   * The Mac says it is closing this phone's connections and keeping the
   * pairing. Held in memory for this run, and on the stored host for the next
   * launch, so neither reconnects by itself.
   */
  private holdForMac(params: unknown): void {
    this.heldByMac = true;
    const reason = params && typeof params === "object" && typeof (params as { reason?: unknown }).reason === "string" ? (params as { reason: string }).reason : "";
    this.log("info", "The computer disconnected this phone", reason ? safeError(reason) : undefined);
    if (!this.active) return;
    const held = { ...this.active.host, disconnectedOnMacAt: Date.now() };
    this.active.host = held;
    void updateStoredHost(held).catch(() => undefined);
  }

  /**
   * The relay or the pinned Mac refused this pairing's credential (#1315):
   * the phone was revoked, so its diagnostics stop authorizing reports. A
   * network failure, a dropped socket and a disconnect chosen on the Mac
   * (`pairing.disconnected`) keep the pairing and are not this.
   */
  private refusedBy(pairing: SupportPairing, cause: unknown, transport: "direct" | "relay"): void {
    if (cause instanceof CredentialRefusedError) {
      const current = isCurrentPairingInstance(pairing);
      revokePairingInstance(pairing);
      if (current) {
        for (const listener of [...this.refusedListeners]) listener(pairing.hostId, transport);
      }
    }
  }

  /** The person reconnects: the stored hold goes, so the next launch connects by itself again. */
  private releaseHold(): void {
    if (!this.active?.host.disconnectedOnMacAt) return;
    const { disconnectedOnMacAt: _held, ...released } = this.active.host;
    this.active.host = released;
    void updateStoredHost(released).catch(() => undefined);
  }

  private async refreshEndpoints(client: RelayClient, generation: number): Promise<void> {
    try {
      const response = await client.request("pairing.getEndpoints", {}, 5_000).catch((error: unknown) => {
        // A network change can leave TCP apparently open. Probe the encrypted
        // channel so a silent dead path also starts a fresh candidate race.
        if (generation === this.generation && this.client === client) client.close(PHONE_CLOSE.probeTimeout);
        throw error;
      });
      if (!response.ok) return; // Older hosts can keep using their saved endpoint.
      const endpoints = PairingGetEndpointsResultSchema.parse(response.value);
      if (generation !== this.generation || this.client !== client || !this.active) return;
      const relay = endpoints.relay && (!this.active.host.relay || endpoints.relay.relayHostId === this.active.host.relay.relayHostId)
        ? endpoints.relay
        : undefined;
      if (!endpoints.directEndpoints && !relay) return;
      const host = {
        ...this.active.host,
        ...(endpoints.directEndpoints ? { directEndpoints: endpoints.directEndpoints } : {}),
        ...(relay ? { relay } : {}),
      };
      this.active.host = host;
      await updateStoredHost(host);
    } catch (error) {
      if (generation === this.generation && this.client === client) this.log("warning", "Address refresh deferred", safeError(error));
    }
  }

  private emitStage(stage: ConnectionStage, attempt: number): void {
    if (stage === "connected") {
      this.resumeDeadline = 0;
      for (const done of [...this.connectedWaiters]) done();
    }
    if (stage === "connected" || stage === "idle") this.endQuiet(false);
    else if (this.quiet) {
      // Not shown yet: most returns from the background are connected again before anyone could read it.
      this.quiet.pending = [stage, attempt];
      return;
    }
    this.present(stage, attempt);
  }

  private present(stage: ConnectionStage, attempt: number): void {
    this.shown = stage;
    for (const listener of this.stageListeners) listener(stage, attempt);
  }

  private log(level: ConnectionLogEntry["level"], message: string, detail?: string, report?: ReportFields): void {
    const entry = { id: `${Date.now()}-${Math.random()}`, at: Date.now(), level, message, ...(detail ? { detail } : {}) };
    const active = this.active;
    if (report && active?.host.provenance.kind === "automatic") {
      reportFields.set(entry, { ...report, owner: active.host.provenance.userId, hostId: active.host.id, instance: active.pairing });
    }
    for (const listener of this.logListeners) listener(entry);
  }
}

type ConnectionCandidate = { client: RelayClient; host: StoredHost; path: "direct" | "relay"; resumeVersion?: number };

function firstCandidate(attempts: Promise<ConnectionCandidate>[]): Promise<ConnectionCandidate> {
  return new Promise((resolve, reject) => {
    let failures = 0;
    let settled = false;
    const errors: string[] = [];
    const problems: (ConnectionProblem | null)[] = [];
    for (const attempt of attempts) {
      void attempt.then((candidate) => {
        if (settled) return candidate.client.close();
        settled = true;
        resolve(candidate);
      }).catch((error: unknown) => {
        errors.push(safeError(error));
        problems.push(connectionProblem(error));
        failures++;
        // The joined reasons are for the log; the classification survives them (#1316).
        if (!settled && failures === attempts.length) reject(new ConnectionAttemptError(errors.join("; "), decisiveProblem(problems)));
      });
    }
  });
}

async function resolveRelay(host: StoredHost & { relay: NonNullable<StoredHost["relay"]> }, resumeToken: string): Promise<StoredHost> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch(new URL("/v1/resolve", host.relay.directorUrl), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ v: 1, relayHostId: host.relay.relayHostId, resumeToken }), redirect: "error", signal: controller.signal });
    if (!response.ok) throw new Error(`Relay director returned ${response.status}`);
    const raw = await response.text();
    if (new TextEncoder().encode(raw).length > 16 * 1_024) throw new Error("Relay director response too large");
    const result = resolvedSchema.parse(JSON.parse(raw));
    const updated = { ...host, relay: { ...host.relay, cellUrl: result.cellUrl, assignmentEpoch: result.assignmentEpoch } };
    return updated;
  } finally {
    clearTimeout(timeout);
  }
}

const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));
/** Private RFC1918 LAN and mDNS `.local` endpoints cannot answer over cellular, unlike Tailscale (`100.64.0.0/10`) or `wss://`. */
function isLanOnlyDirectEndpoint(endpoint: string): boolean {
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "ws:") return false;
    const host = url.hostname.toLowerCase();
    if (host.endsWith(".local")) return true;
    const parts = host.split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    const [a, b] = parts as [number, number, number, number];
    return a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
  } catch {
    return false;
  }
}
const relayError = (error: unknown) => {
  const meaning = error instanceof RelayOuterError ? RELAY_REFUSALS[error.code] : undefined;
  return meaning ? `${safeError(error)} (${meaning})` : safeError(error);
};
const safeError = (value: unknown) => {
  const message = value instanceof RelayOuterError ? closeDetail(value) : value instanceof Error ? value.message : typeof value === "string" ? value : "Unknown connection error";
  return message.replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]");
};
const redactEndpoint = (value: string) => { try { return new URL(value).origin; } catch { return "relay endpoint"; } };
const isStreamRefusal = (value: unknown): value is { type: "error"; error: { code: string } } => {
  if (!value || typeof value !== "object") return false;
  const error = (value as { error?: unknown }).error;
  return (value as { type?: unknown }).type === "error" && !!error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string";
};
