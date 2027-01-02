import { HostApi, type HostFeatures, type SessionSummary } from "../data/host-api";
import type { AccountHost } from "../pairing/account-client";
import { accountHostIdentityMatches } from "../pairing/account-identity";
import { readHostCredential, type HostCredential, type StoredHost } from "../store/hosts";
import { HostConnection, type ConnectionStage } from "./connection";
import type { DeviceDescription } from "./device-describe";
import type { PhoneNetwork } from "./network";
import type { RelayEvent } from "./relay-client";

/** Default maximum number of secondary paired hosts kept warm alongside the foreground host. */
export const DEFAULT_MAX_SECONDARY_HOSTS = 4;
/** Hard upper bound to protect mobile battery, memory, and socket limits. */
export const MAX_SECONDARY_HOSTS_LIMIT = 8;
/** Default debounce window for coalescing burst summary/notification updates. */
export const DEFAULT_COALESCE_MS = 250;
/** Coalesce window used when the pool is marked idle (e.g., dashboard not on screen). */
export const DEFAULT_IDLE_COALESCE_MS = 1_500;
/** Default periodic summary refresh interval for connected secondary hosts while active. */
export const DEFAULT_SECONDARY_POLL_MS = 60_000;
/** Periodic summary refresh interval for secondary hosts while idle. */
export const DEFAULT_IDLE_POLL_MS = 180_000;

export type PooledHostRole = "foreground" | "secondary";
export type PoolAppState = "active" | "background";

export interface PooledHostSnapshot {
  hostId: string;
  host: StoredHost;
  role: PooledHostRole;
  stage: ConnectionStage;
  attempt: number;
  transport: "direct" | "relay" | null;
  sessions: readonly SessionSummary[];
  features: HostFeatures | null;
  lastUpdatedAt: number | null;
  /** Its list was read, or found unchanged, on the connection there is now. What it said on an earlier one may be hours old. */
  listed: boolean;
  /** Goes up with each new connection: what was read on an earlier one, or changed in between, is to be read again. */
  epoch: number;
  error: string | null;
  /** True only for secondary hosts that hold lightweight summary+notification subscriptions. */
  lightweight: boolean;
}

export interface HostPoolSnapshot {
  foregroundHostId: string | null;
  appState: PoolAppState;
  idle: boolean;
  maxSecondaryHosts: number;
  hosts: Readonly<Record<string, PooledHostSnapshot>>;
  /** Ordered list: foreground first (when present), then secondary hosts by most recent connection. */
  orderedHostIds: readonly string[];
  /** Number of active secondary connections currently managed in the pool. */
  secondaryCount: number;
  /** Monotonic revision incremented on every coalesced state emission. */
  revision: number;
}

/** Minimal connection surface needed by `HostConnectionPool` (implemented by `HostConnection`). */
export interface PoolableConnection {
  start(host: StoredHost, credential: HostCredential): void;
  stop(reason?: string): void;
  restart(reason?: string, byPerson?: boolean): void;
  background(): void;
  foreground(): boolean;
  networkChanged(network: PhoneNetwork): void;
  transport(): "direct" | "relay" | null;
  onStage(listener: (stage: ConnectionStage, attempt: number) => void): () => void;
  onEvent(listener: (event: RelayEvent) => void): () => void;
  onConnected(listener: (kind: "new" | "resumed") => void): () => void;
  onRefused?: (listener: (hostId: string, transport: "direct" | "relay") => void) => () => void;
  subscribe(method: string, params: unknown, listener: (result: unknown) => void): () => void;
  request<T>(method: string, params?: unknown): Promise<{ ok: true; value: T } | { ok: false; refusal: { code: string; message: string } }>;
  reassemblesFragments(): Promise<boolean>;
  awaitConnected(milliseconds?: number): Promise<boolean>;
}

export interface HostPoolNotificationEvent {
  hostId: string;
  event: unknown;
}

export interface HostConnectionPoolOptions {
  /** Maximum number of secondary paired hosts to maintain simultaneously (default 4). */
  maxSecondaryHosts?: number;
  /** Coalesce window for snapshot emissions & burst `sessions.changed` refreshes (default 250ms). */
  coalesceMs?: number;
  /** Coalesce window while `idle` is true (default 1500ms). */
  idleCoalesceMs?: number;
  /** Periodic lightweight `sessions.summaries` refresh interval for secondary hosts (default 60s, 0 disables). */
  secondaryPollMs?: number;
  /** Periodic refresh interval while idle (default 180s, 0 disables). */
  idlePollMs?: number;
  /** Device metadata passed to newly created `HostConnection` instances. */
  device?: DeviceDescription | null;
  /** Existing foreground connection/API pair to coordinate with (optional). */
  foreground?: { connection: PoolableConnection; api: HostApi };
  /** Injectable connection factory for testing. */
  createConnection?: (host: StoredHost, role: PooledHostRole) => PoolableConnection;
  /** Injectable API factory for testing. */
  createApi?: (connection: PoolableConnection, host: StoredHost, role: PooledHostRole) => HostApi;
  /** Injectable credential loader (defaults to Keychain `readHostCredential`). */
  loadCredential?: (hostId: string) => Promise<HostCredential | null>;
  /** Optional handler invoked when a secondary host delivers a `notifications.subscribe` event. */
  onSecondaryNotification?: (payload: HostPoolNotificationEvent) => void;
  /** A secondary host answered for its sessions, with a changed list or with word that nothing changed. */
  onSecondarySessions?: (heard: { host: StoredHost; sessions: SessionSummary[]; at: number }) => void;
  /** The pool let go of a secondary host: nobody hears of its sessions here any more. */
  onSecondaryGone?: (hostId: string) => void;
  /** A secondary host's credential was authoritatively refused (e.g. revoked on desktop). */
  onSecondaryRefused?: (hostId: string, transport: "direct" | "relay") => void;
  /** Clock provider for deterministic testing. */
  now?: () => number;
}

interface ManagedEntry {
  hostId: string;
  host: StoredHost;
  role: PooledHostRole;
  connection: PoolableConnection;
  api: HostApi;
  /** True when the pool owns the lifecycle of `connection` (so it calls `stop()` on teardown). */
  owned: boolean;
  stage: ConnectionStage;
  attempt: number;
  sessions: SessionSummary[];
  features: HostFeatures | null;
  lastUpdatedAt: number | null;
  listed: boolean;
  epoch: number;
  error: string | null;
  unsubscribers: (() => void)[];
  notificationsUnsub: (() => void) | null;
  refreshTimer: ReturnType<typeof setTimeout> | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  refreshInFlight: boolean;
  refreshQueued: boolean;
  generation: number;
}

/**
 * Clamp `maxSecondaryHosts` into the safe `[0, MAX_SECONDARY_HOSTS_LIMIT]` range.
 */
export function clampMaxSecondaryHosts(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_SECONDARY_HOSTS;
  return Math.max(0, Math.min(MAX_SECONDARY_HOSTS_LIMIT, Math.floor(value)));
}

/**
 * Select up to `maxSecondaryHosts` paired hosts eligible for lightweight secondary
 * connections alongside the foreground host.
 *
 * Rules:
 * - Excludes `foregroundHostId`.
 * - Excludes hosts disconnected on the computer (`disconnectedOnMacAt`).
 * - Excludes hosts explicitly known to be offline (`reachability === "exited"`).
 * - Prioritizes verified online hosts (`reachability === "live"`), then most
 *   recently connected (`lastConnectedAt` descending), then stable `id` order.
 */
export function selectSecondaryHosts(
  hosts: readonly StoredHost[],
  accountHosts: readonly AccountHost[],
  foregroundHostId: string | null,
  maxSecondaryHosts: number,
): StoredHost[] {
  const limit = clampMaxSecondaryHosts(maxSecondaryHosts);
  if (limit === 0) return [];

  const byKey = new Map(
    accountHosts
      .filter(accountHostIdentityMatches)
      .map((account) => [account.hostPublicKeyB64, account]),
  );

  const candidates = hosts
    .filter((host) => {
      if (host.id === foregroundHostId) return false;
      if (host.disconnectedOnMacAt) return false;
      const account = byKey.get(host.publicKeyB64);
      if (account?.reachability === "exited") return false;
      return true;
    })
    .map((host) => {
      const account = byKey.get(host.publicKeyB64);
      const isLive = account?.reachability === "live";
      return { host, isLive };
    });

  candidates.sort((left, right) => {
    if (left.isLive !== right.isLive) return left.isLive ? -1 : 1;
    if (left.host.lastConnectedAt !== right.host.lastConnectedAt) {
      return right.host.lastConnectedAt - left.host.lastConnectedAt;
    }
    return left.host.id.localeCompare(right.host.id);
  });

  return candidates.slice(0, limit).map((entry) => entry.host);
}

/**
 * Multi-host connection pool for PRO-637:
 * - Maintains 1 foreground host (full session/terminal subscriptions)
 * - Maintains up to `maxSecondaryHosts` (default 4) online paired hosts with
 *   lightweight summary-only subscriptions (`sessions.summaries` + `notifications.subscribe`)
 * - Coalesces burst updates before notifying subscribers
 * - Throttles when idle and pauses secondary polling/connections when backgrounded
 */
export class HostConnectionPool {
  private readonly maxSecondary: number;
  private readonly coalesceMs: number;
  private readonly idleCoalesceMs: number;
  private readonly secondaryPollMs: number;
  private readonly idlePollMs: number;
  private readonly device: DeviceDescription | null;
  private readonly createConnection: (host: StoredHost, role: PooledHostRole) => PoolableConnection;
  private readonly createApi: (connection: PoolableConnection, host: StoredHost, role: PooledHostRole) => HostApi;
  private readonly loadCredential: (hostId: string) => Promise<HostCredential | null>;
  private readonly onSecondaryNotification?: (payload: HostPoolNotificationEvent) => void;
  private readonly onSecondarySessions?: HostConnectionPoolOptions["onSecondarySessions"];
  private readonly onSecondaryGone?: HostConnectionPoolOptions["onSecondaryGone"];
  private readonly onSecondaryRefused?: HostConnectionPoolOptions["onSecondaryRefused"];
  private readonly now: () => number;
  private readonly externalForeground?: { connection: PoolableConnection; api: HostApi };

  private entries = new Map<string, ManagedEntry>();
  private allHosts: StoredHost[] = [];
  private accountHosts: AccountHost[] = [];
  private foregroundHostId: string | null = null;
  private appState: PoolAppState = "active";
  private idle = false;
  private disposed = false;
  private revision = 0;

  private listeners = new Set<() => void>();
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = false;
  private snapshot: HostPoolSnapshot;

  constructor(options: HostConnectionPoolOptions = {}) {
    this.maxSecondary = clampMaxSecondaryHosts(options.maxSecondaryHosts);
    this.coalesceMs = Math.max(0, options.coalesceMs ?? DEFAULT_COALESCE_MS);
    this.idleCoalesceMs = Math.max(this.coalesceMs, options.idleCoalesceMs ?? DEFAULT_IDLE_COALESCE_MS);
    this.secondaryPollMs = Math.max(0, options.secondaryPollMs ?? DEFAULT_SECONDARY_POLL_MS);
    this.idlePollMs = Math.max(0, options.idlePollMs ?? DEFAULT_IDLE_POLL_MS);
    this.device = options.device ?? null;
    this.externalForeground = options.foreground;
    this.createConnection = options.createConnection ?? (() => new HostConnection(this.device));
    this.createApi = options.createApi ?? ((conn) => new HostApi(conn as HostConnection));
    this.loadCredential = options.loadCredential ?? readHostCredential;
    this.onSecondaryNotification = options.onSecondaryNotification;
    this.onSecondarySessions = options.onSecondarySessions;
    this.onSecondaryGone = options.onSecondaryGone;
    this.onSecondaryRefused = options.onSecondaryRefused;
    this.now = options.now ?? Date.now;
    this.snapshot = this.buildSnapshot();
  }

  /** Subscribe to coalesced snapshot updates (compatible with `useSyncExternalStore`). */
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Current immutable pool snapshot. */
  getSnapshot = (): HostPoolSnapshot => this.snapshot;

  /** Get the `HostApi` for a currently pooled host (foreground or secondary). */
  getApi(hostId: string): HostApi | null {
    return this.entries.get(hostId)?.api ?? null;
  }

  /** Get the `PoolableConnection` for a currently pooled host. */
  getConnection(hostId: string): PoolableConnection | null {
    return this.entries.get(hostId)?.connection ?? null;
  }

  /**
   * Synchronize the known paired hosts, account reachability records, and
   * chosen foreground host ID. Starts eligible secondary hosts (up to
   * `maxSecondaryHosts`) and tears down removed/offline/excess hosts.
   */
  syncHosts(params: {
    hosts: readonly StoredHost[];
    accountHosts?: readonly AccountHost[];
    foregroundHostId?: string | null;
  }): void {
    if (this.disposed) return;
    this.allHosts = [...params.hosts];
    if (params.accountHosts !== undefined) {
      this.accountHosts = [...params.accountHosts];
    }
    if (params.foregroundHostId !== undefined) {
      this.foregroundHostId = params.foregroundHostId;
    }
    this.reconcile();
  }

  /**
   * Update the active foreground host without tearing down healthy secondary
   * connections. If an external foreground connection is provided, it tracks
   * the new host while demoting the previous foreground host to secondary if
   * eligible.
   */
  setForegroundHost(hostId: string | null): void {
    if (this.disposed || this.foregroundHostId === hostId) return;
    this.foregroundHostId = hostId;
    this.reconcile();
  }

  /**
   * Feed already-fetched sessions for the foreground host (e.g. from `AppProvider`)
   * so the pool snapshot reflects the exact same list without duplicate RPCs.
   */
  updateForegroundSessions(hostId: string, sessions: readonly SessionSummary[], stage?: ConnectionStage): void {
    if (this.disposed) return;
    const entry = this.entries.get(hostId);
    if (!entry) return;
    entry.sessions = [...sessions];
    entry.lastUpdatedAt = this.now();
    // The foreground's list may be the one kept from before. Whether it was read is the app's to say (`sessionsRead`).
    entry.listed = false;
    entry.error = null;
    if (stage !== undefined) entry.stage = stage;
    this.scheduleEmit();
  }

  /**
   * Mark the pool idle (e.g. Unified Dashboard not currently visible) to
   * lengthen coalescing windows and slow secondary polling.
   */
  setIdle(idle: boolean): void {
    if (this.disposed || this.idle === idle) return;
    this.idle = idle;
    for (const entry of this.entries.values()) {
      if (entry.role === "secondary") {
        this.restartPollTimer(entry);
      }
    }
    this.scheduleEmit(true);
  }

  /**
   * App moved to background: pause all managed connections, cancel pending
   * secondary poll/refresh timers, and flush no further background requests.
   */
  background(): void {
    if (this.disposed || this.appState === "background") return;
    this.appState = "background";
    for (const entry of this.entries.values()) {
      this.clearEntryTimers(entry);
      if (entry.owned) {
        entry.connection.background();
      }
    }
    this.scheduleEmit(true);
  }

  /**
   * App returned to foreground: resume managed connections, re-reconcile the
   * secondary pool, and trigger lightweight refreshes on connected secondaries.
   */
  foreground(): void {
    if (this.disposed || this.appState === "active") return;
    this.appState = "active";
    for (const entry of this.entries.values()) {
      if (entry.owned) {
        const resumed = entry.connection.foreground();
        if (!resumed && entry.stage !== "connected" && entry.stage !== "connecting") {
          entry.connection.restart("app returned to foreground");
        }
      }
      if (entry.role === "secondary" && entry.stage === "connected") {
        this.scheduleSecondaryRefresh(entry, true);
        this.restartPollTimer(entry);
      }
    }
    this.reconcile();
    this.scheduleEmit(true);
  }

  /** Propagate OS network changes to all managed connections. */
  networkChanged(network: PhoneNetwork): void {
    if (this.disposed) return;
    for (const entry of this.entries.values()) {
      if (entry.owned) {
        entry.connection.networkChanged(network);
      }
    }
  }

  /** Force an immediate summary refresh across connected secondary hosts (skipped if backgrounded). */
  async refreshAllSecondaries(): Promise<void> {
    if (this.disposed || this.appState === "background") return;
    const tasks: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.role === "secondary" && entry.stage === "connected") {
        tasks.push(this.fetchSecondarySummaries(entry));
      }
    }
    await Promise.all(tasks);
  }

  /** Stop all owned connections, clear all timers, and detach listeners. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    for (const entry of [...this.entries.values()]) {
      this.teardownEntry(entry);
    }
    this.entries.clear();
    this.listeners.clear();
    this.snapshot = this.buildSnapshot();
  }

  private reconcile(): void {
    const hostById = new Map(this.allHosts.map((host) => [host.id, host]));
    const fgHost = this.foregroundHostId ? hostById.get(this.foregroundHostId) ?? null : null;
    const desiredSecondaries = selectSecondaryHosts(
      this.allHosts,
      this.accountHosts,
      fgHost?.id ?? null,
      this.maxSecondary,
    );

    const desiredRoles = new Map<string, { host: StoredHost; role: PooledHostRole }>();
    if (fgHost) {
      desiredRoles.set(fgHost.id, { host: fgHost, role: "foreground" });
    }
    for (const host of desiredSecondaries) {
      desiredRoles.set(host.id, { host, role: "secondary" });
    }

    // 1. Tear down entries no longer desired, or entries whose role changed when externalForeground is used.
    for (const [hostId, entry] of [...this.entries]) {
      const target = desiredRoles.get(hostId);
      if (!target) {
        this.teardownEntry(entry);
        this.entries.delete(hostId);
        continue;
      }
      entry.host = target.host;
      if (entry.role !== target.role) {
        // When an external foreground connection is provided, swapping roles requires re-attaching.
        if (this.externalForeground) {
          this.teardownEntry(entry);
          this.entries.delete(hostId);
        } else {
          this.transitionRole(entry, target.role);
        }
      }
    }

    // 2. Add missing desired entries.
    for (const [hostId, { host, role }] of desiredRoles) {
      if (this.entries.has(hostId)) continue;
      this.addEntry(host, role);
    }

    this.scheduleEmit(true);
  }

  private transitionRole(entry: ManagedEntry, nextRole: PooledHostRole): void {
    entry.role = nextRole;
    if (nextRole === "foreground") {
      // Foreground host uses full subscriptions elsewhere; stop lightweight secondary poll/sub.
      this.clearEntryTimers(entry);
      entry.notificationsUnsub?.();
      entry.notificationsUnsub = null;
    } else if (entry.stage === "connected") {
      this.attachSecondaryLightweightStreams(entry);
      if (this.appState === "active") {
        this.scheduleSecondaryRefresh(entry, true);
        this.restartPollTimer(entry);
      }
    }
  }

  private addEntry(host: StoredHost, role: PooledHostRole): void {
    const useExternal = role === "foreground" && !!this.externalForeground;
    const connection = useExternal
      ? this.externalForeground!.connection
      : this.createConnection(host, role);
    const api = useExternal
      ? this.externalForeground!.api
      : this.createApi(connection, host, role);

    const entry: ManagedEntry = {
      hostId: host.id,
      host,
      role,
      connection,
      api,
      owned: !useExternal,
      stage: "idle",
      attempt: 0,
      sessions: [],
      features: null,
      lastUpdatedAt: null,
      listed: false,
      epoch: 0,
      error: null,
      unsubscribers: [],
      notificationsUnsub: null,
      refreshTimer: null,
      pollTimer: null,
      refreshInFlight: false,
      refreshQueued: false,
      generation: 0,
    };

    this.entries.set(host.id, entry);

    entry.unsubscribers.push(
      connection.onStage((stage, attempt) => {
        if (this.entries.get(host.id) !== entry) return;
        entry.stage = stage;
        entry.attempt = attempt;
        if (stage !== "connected") entry.listed = false;
        if (stage === "connected") {
          entry.epoch += 1;
          entry.error = null;
          if (entry.role === "secondary") {
            // The computer may offer other things than before: it is asked again, as the one in use is.
            entry.api.resetConnection?.();
            this.attachSecondaryLightweightStreams(entry);
            if (this.appState === "active") {
              this.scheduleSecondaryRefresh(entry, true);
              this.restartPollTimer(entry);
            }
          }
        } else if (stage === "idle" || stage === "disconnected-on-mac") {
          this.clearEntryTimers(entry);
          entry.notificationsUnsub?.();
          entry.notificationsUnsub = null;
        }
        this.scheduleEmit();
      }),
      connection.onEvent((event) => {
        if (this.entries.get(host.id) !== entry) return;
        if (entry.role !== "secondary") return;
        if (event.method === "sessions.changed") {
          if (this.appState === "active") {
            this.scheduleSecondaryRefresh(entry, false);
          }
        } else if (event.method === "notifications.event") {
          this.onSecondaryNotification?.({ hostId: entry.hostId, event: event.params });
        }
      }),
      connection.onConnected((kind) => {
        if (this.entries.get(host.id) !== entry) return;
        if (kind === "resumed") {
          entry.epoch += 1;
          this.scheduleEmit();
        }
        if (kind === "resumed" && entry.role === "secondary" && this.appState === "active") {
          this.scheduleSecondaryRefresh(entry, true);
        }
      }),
      ...(connection.onRefused
        ? [
            connection.onRefused((refusedHostId, transport) => {
              if (this.entries.get(host.id) !== entry || entry.role !== "secondary") return;
              // Stop an automatic secondary socket immediately on TLS-authenticated
              // Relay refusal (or direct refusal when no Relay is configured) so it
              // never spins in reconnect backoff while async cleanup runs.
              if (entry.host.provenance.kind === "automatic" && (transport === "relay" || !entry.host.relay)) {
                entry.connection.stop("credential refused by host");
              }
              this.onSecondaryRefused?.(refusedHostId, transport);
            }),
          ]
        : []),
    );

    if (entry.owned) {
      if (this.appState === "background") {
        // Stay idle until app returns to foreground.
        return;
      }
      const gen = ++entry.generation;
      void this.loadCredential(host.id)
        .then((credential) => {
          if (this.disposed || this.entries.get(host.id) !== entry || entry.generation !== gen) return;
          if (this.appState === "background") return;
          if (!credential) {
            entry.error = "Credential unavailable";
            this.scheduleEmit();
            return;
          }
          entry.connection.start(entry.host, credential);
        })
        .catch((cause: unknown) => {
          if (this.disposed || this.entries.get(host.id) !== entry || entry.generation !== gen) return;
          entry.error = cause instanceof Error ? cause.message : "Could not load host credential";
          this.scheduleEmit();
        });
    }
  }

  /**
   * Secondary hosts ONLY subscribe to lightweight notification stream and
   * fetch `sessions.summaries`. They NEVER open `session.subscribe`,
   * `terminal.subscribe`, or `sync.prefetch`.
   */
  private attachSecondaryLightweightStreams(entry: ManagedEntry): void {
    if (entry.notificationsUnsub) return;
    entry.notificationsUnsub = entry.connection.subscribe("notifications.subscribe", {}, (payload) => {
      if (this.entries.get(entry.hostId) !== entry) return;
      const event = payload && typeof payload === "object" && "event" in payload
        ? (payload as { event?: unknown }).event
        : payload;
      // Ignore pure subscription-ack packets.
      if (event && typeof event === "object" && "subscriptionId" in event && !("seq" in event)) {
        return;
      }
      this.onSecondaryNotification?.({ hostId: entry.hostId, event });
    });
  }

  private scheduleSecondaryRefresh(entry: ManagedEntry, immediate: boolean): void {
    if (this.disposed || this.appState === "background" || entry.role !== "secondary") return;
    if (immediate) {
      if (entry.refreshTimer) {
        clearTimeout(entry.refreshTimer);
        entry.refreshTimer = null;
      }
      void this.fetchSecondarySummaries(entry);
      return;
    }
    if (entry.refreshTimer) return;
    const delay = this.idle ? this.idleCoalesceMs : this.coalesceMs;
    entry.refreshTimer = setTimeout(() => {
      entry.refreshTimer = null;
      void this.fetchSecondarySummaries(entry);
    }, delay);
  }

  private async fetchSecondarySummaries(entry: ManagedEntry): Promise<void> {
    if (this.disposed || this.appState === "background" || this.entries.get(entry.hostId) !== entry) return;
    if (entry.refreshInFlight) {
      entry.refreshQueued = true;
      return;
    }
    entry.refreshInFlight = true;
    try {
      do {
        entry.refreshQueued = false;
        const [features, result] = await Promise.all([
          entry.api.features().catch(() => entry.features),
          entry.api.summariesWithStatus(),
        ]);
        if (this.disposed || this.entries.get(entry.hostId) !== entry) return;
        if (features) entry.features = features;
        if (result.notModified || result.sessions) {
          // An unchanged list says as much as a new one: that this is how it stands now.
          const news = !result.notModified || !entry.listed || entry.error !== null;
          if (!result.notModified && result.sessions) entry.sessions = result.sessions;
          entry.lastUpdatedAt = this.now();
          entry.listed = entry.stage === "connected";
          entry.error = null;
          if (entry.listed && entry.role === "secondary") this.onSecondarySessions?.({ host: entry.host, sessions: entry.sessions, at: entry.lastUpdatedAt });
          if (news) this.scheduleEmit();
        }
      } while (entry.refreshQueued && !this.disposed && this.appState === "active" && this.entries.get(entry.hostId) === entry);
    } catch (cause: unknown) {
      if (this.entries.get(entry.hostId) === entry) {
        entry.error = cause instanceof Error ? cause.message : "Failed to refresh sessions";
        entry.listed = false;
        this.scheduleEmit();
      }
    } finally {
      entry.refreshInFlight = false;
    }
  }

  private restartPollTimer(entry: ManagedEntry): void {
    if (entry.pollTimer) {
      clearInterval(entry.pollTimer);
      entry.pollTimer = null;
    }
    if (this.appState === "background" || entry.role !== "secondary" || entry.stage !== "connected") {
      return;
    }
    const interval = this.idle ? this.idlePollMs : this.secondaryPollMs;
    if (interval <= 0) return;
    entry.pollTimer = setInterval(() => {
      if (this.appState === "active" && entry.stage === "connected") {
        void this.fetchSecondarySummaries(entry);
      }
    }, interval);
  }

  private clearEntryTimers(entry: ManagedEntry): void {
    if (entry.refreshTimer) {
      clearTimeout(entry.refreshTimer);
      entry.refreshTimer = null;
    }
    if (entry.pollTimer) {
      clearInterval(entry.pollTimer);
      entry.pollTimer = null;
    }
  }

  private teardownEntry(entry: ManagedEntry): void {
    entry.generation++;
    this.clearEntryTimers(entry);
    entry.notificationsUnsub?.();
    entry.notificationsUnsub = null;
    for (const unsub of entry.unsubscribers) unsub();
    entry.unsubscribers = [];
    if (entry.owned) {
      entry.connection.stop("removed from host pool");
    }
    if (entry.role === "secondary" && entry.hostId !== this.foregroundHostId) this.onSecondaryGone?.(entry.hostId);
  }

  private scheduleEmit(immediate = false): void {
    if (this.disposed) return;
    this.dirty = true;
    const windowMs = this.idle ? this.idleCoalesceMs : this.coalesceMs;
    if (immediate || windowMs === 0) {
      this.flushEmit();
      return;
    }
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(() => {
      this.emitTimer = null;
      this.flushEmit();
    }, windowMs);
  }

  private flushEmit(): void {
    if (this.emitTimer) {
      clearTimeout(this.emitTimer);
      this.emitTimer = null;
    }
    if (!this.dirty && this.revision > 0) return;
    this.dirty = false;
    this.revision += 1;
    this.snapshot = this.buildSnapshot();
    for (const listener of [...this.listeners]) {
      listener();
    }
  }

  private buildSnapshot(): HostPoolSnapshot {
    const hosts: Record<string, PooledHostSnapshot> = {};
    const ordered: ManagedEntry[] = [...this.entries.values()];
    ordered.sort((left, right) => {
      if (left.role !== right.role) return left.role === "foreground" ? -1 : 1;
      if (left.host.lastConnectedAt !== right.host.lastConnectedAt) {
        return right.host.lastConnectedAt - left.host.lastConnectedAt;
      }
      return left.hostId.localeCompare(right.hostId);
    });

    let secondaryCount = 0;
    for (const entry of ordered) {
      if (entry.role === "secondary") secondaryCount += 1;
      hosts[entry.hostId] = {
        hostId: entry.hostId,
        host: entry.host,
        role: entry.role,
        stage: entry.stage,
        attempt: entry.attempt,
        transport: entry.connection.transport(),
        sessions: entry.sessions,
        features: entry.features,
        lastUpdatedAt: entry.lastUpdatedAt,
        listed: entry.listed,
        epoch: entry.epoch,
        error: entry.error,
        lightweight: entry.role === "secondary",
      };
    }

    return {
      foregroundHostId: this.foregroundHostId,
      appState: this.appState,
      idle: this.idle,
      maxSecondaryHosts: this.maxSecondary,
      hosts,
      orderedHostIds: ordered.map((entry) => entry.hostId),
      secondaryCount,
      revision: this.revision,
    };
  }
}
