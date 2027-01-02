import { forgetConversationState, sendHeldMessages } from "./conversation-state";
import { connectPendingSends, forgetPendingSends } from "./pending-sends";
import { clearLocalStorageKey } from "../data/local-crypto";
import { cacheEpoch, clearTranscriptCaches, readSaved, reclaimOrphanChunks, writeSaved } from "../data/transcript-cache";
import { keepPrefetched, startPrefetch, stopPrefetch } from "../data/prefetch";
import { usePrefetchSetting } from "../data/prefetch-setting";
import AsyncStorage from "@react-native-async-storage/async-storage";
import NetInfo from "@react-native-community/netinfo";
import { AppState, Linking } from "react-native";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type PropsWithChildren } from "react";
import type { AccessCodeAnswer, AccessCodeRequest } from "../auth/access-code";
import { beginSignIn, finishSignIn, forgetStoredSession, readSession, redeemHeldAccessCode, refreshStoredSession, signOut as revokeCloudSession, type SignInResult } from "../auth/native";
import { AUTH_CONFIG, isAuthCallbackUrl, REDEEM_NOT_REACHED, revokeSession, type AccessHold, type CloudSession } from "../auth/protocol";
import { onAnswered } from "../data/answered";
import { HostApi, isSessionSummary, type SessionSummary } from "../data/host-api";
import {
  handleNotificationEvent,
  reconcileAllLocalNotifications,
  restoreLocalNotifications,
} from "../notifications/local";
import { syncPushLockScreenShow } from "../../modules/tx-push-crypto";
import { setLiveNotificationHosts } from "../notifications/live-hosts";
import { discoverMachines, NOT_LET_IN, pairDiscoveredMachine, signOutPairing, type InstallationState } from "../pairing/account";
import {
  subscribeCloudPushTokenRotation,
  syncCloudPushRegistration,
  unregisterCloudPushRegistration,
} from "../notifications/cloud-push";
import {
  clearAllLiveActivities,
  clearHostLiveActivities,
  forgetLiveActivityRequest,
  syncLiveActivitiesForSettings,
  setLiveActivityRefresher,
  syncLiveActivitiesFromSessions,
} from "../notifications/live-activities";
import { loadNotificationSettings, onNotificationSettingsChanged } from "../notifications/store";
import { accountHostIdentityMatches } from "../pairing/account-identity";
import type { AccountHost } from "../pairing/account-client";
import { ACCOUNT_PAIRING_CAPABILITY } from "../pairing/contracts";
import { PairingFailure, pairingStep } from "../pairing/errors";
import { pairFromOffer, recoverPendingPairing, type PairingProgress } from "../pairing/pair";
import { extractPairingNameFromUrl, parsePairingCodeOrThrow } from "../pairing/parse";
import { readHostCredential, readHosts, removeHost, setHostKind, setHostNames, type HostCredential, type StoredHost } from "../store/hosts";
import { clearAccountMachineAutoPairDisabled, readAccountMachinePrefs, setAccountMachineAutoPairDisabled, setAccountMachineHidden, setAccountMachineName, takeAccountMachinePrefs, type AccountMachinePrefs } from "../store/account-machines";
import { readDashboardMode, writeDashboardMode, type DashboardMode } from "../store/dashboard-mode";
import { cleanHostName, FALLBACK_HOST_LABEL, hostDisplayName } from "../store/host-name";
import { CONNECTION_LOG_CAPACITY, HostConnection, type ConnectionLogEntry, type ConnectionStage } from "../transport/connection";
import { isTransportError } from "../transport/connection-errors";
import { HostConnectionPool, type PoolableConnection } from "../transport/host-pool";
import { phoneNetwork } from "../transport/network";
import { PairingNotApprovedError, type RelayEvent } from "../transport/relay-client";
import { useWaited } from "./connection-view";
import { eligibleAutoPairHosts } from "./account-auto-pair";
import { CONNECTION_LOG_STORAGE_KEY, connectionLogStore, useConnectionLogs } from "./connection-log-store";
import { currentDeviceDescription } from "./device-name";

export { connectionLogStore, useConnectionLogs };

export type { DashboardMode };

export interface AppContextValue {
  ready: boolean;
  session: CloudSession | null;
  hosts: StoredHost[];
  /** Every machine signed in to the account, paired here or not (#987). */
  accountHosts: AccountHost[];
  /** The account's machines not paired on this phone. */
  availableHosts: AccountHost[];
  /** Names typed on this phone, and hidden flags, for account machines not paired here (#987). */
  accountMachinePrefs: AccountMachinePrefs;
  installationState: InstallationState;
  activeHost: StoredHost | null;
  connectionStage: ConnectionStage;
  connectionAttempt: number;
  /** Goes up each time the connection is usable again (a reconnect, a return from the background): what is on screen reads what it missed. */
  connectionEpoch: number;
  /** When the phone began trying to connect this time; null while connected or not trying. */
  connectionSince: number | null;
  /** 15 s have passed since `connectionSince` without a connection: kept here once, so every screen says it is waiting together (#983). */
  connectionWaiting: boolean;
  /**
   * False while the phone's last network reading (NetInfo) says it has no network. Only ever a hint for what to
   * say: a reading can be stale (PRO-603), so no request is refused on it alone; a failed request says offline.
   */
  online: boolean;
  /** Ask the OS for its network reading again: on Try again, say. Coming back to the front does it by itself. */
  refreshNetwork(): void;
  /** Try to connect now rather than after the reconnect delay, and count the wait afresh. */
  retryConnection(): void;
  sessions: SessionSummary[];
  /** The selected host has no saved list and its first read has not finished. */
  loadingSessions: boolean;
  /** The list was read on the connection there is now. False while what is shown is what the computer said before. */
  sessionsRead: boolean;
  /** A pairing or discovery is under way. Never drawn as a spinner: only a pull to refresh shows one (#983). */
  loadingMachines: boolean;
  error: string | null;
  logs: ConnectionLogEntry[];
  connection: HostConnection;
  api: HostApi;
  /** Multi-host connection pool for Unified Agent Dashboard mode (PRO-637). */
  hostPool: HostConnectionPool;
  /** Whether the Sessions screen shows the active single host or "All machines & Cloud". */
  dashboardMode: DashboardMode;
  /** Remembered on this phone, as the person's choice. */
  setDashboardMode(mode: DashboardMode): void;
  /** Keep a connection to every machine while a screen that shows them is open; call what it returns when it closes. */
  watchMachines(): () => void;
  signIn(): Promise<void>;
  /** A sign-in is under way, from its sheet closing until the phone knows how it ended (25.08: "Signing in…"). */
  signingIn: boolean;
  /**
   * A sign-in the server holds at the private beta until an access code is
   * accepted (PRO-551); null otherwise. Nothing of the account is on the phone
   * meanwhile. The ticket that redeems a code is not here: it never leaves the provider.
   */
  accessCode: AccessCodeRequest | null;
  /** Sends a code for the held sign-in. Accepted, the person is signed in at once; the screen closes with `finishAccessCode`. */
  redeemAccessCode(code: string): Promise<AccessCodeAnswer>;
  /** Cancel on the access code screen: the held sign-in and its ticket are dropped, and the person is signed out. */
  cancelAccessCode(): void;
  /** The accepted page has been shown: the access code screen closes. */
  finishAccessCode(): void;
  signOut(): Promise<void>;
  /**
   * Sign in again in a sheet that shares nothing with the browser, as the
   * signed-in account only (PRO-584: deleting the account asks for a recent
   * sign-in). The new session replaces the old one, which is ended.
   */
  reauthenticate(): Promise<"signed-in" | "closed" | "other-account" | "no-account">;
  /**
   * The account's deletion is scheduled: the server signed out every device,
   * so this phone forgets the sign-in, its account pairings and (with the
   * session gone) its workspace keys and saved conversations, asking nothing
   * of the server.
   */
  forgetDeletedAccount(): Promise<void>;
  refreshMachines(options?: { force?: boolean }): Promise<void>;
  pairAvailable(host: AccountHost): Promise<void>;
  pairCode(code: string): Promise<void>;
  /** While a QR pairing runs: the fingerprint to compare with the Mac's, and whether the Mac is waiting for the person to approve (PRO-314). */
  pairingProgress: PairingProgress | null;
  /** Name of an account computer currently being contacted for pairing before the fingerprint arrives. */
  pairingHostName?: string | null;
  retryPairing(): Promise<void>;
  /** Select a computer without restarting a usable connection; false if selection failed or was superseded. */
  connectHost(host: StoredHost): Promise<boolean>;
  disconnectHost(): void;
  /** Unpair a computer: it is asked to drop this phone too when it is the one connected, then forgotten here either way. */
  forgetHost(hostId: string): Promise<void>;
  /** Call a computer something else on this phone; an empty name goes back to the computer's own. */
  renameHost(hostId: string, name: string): Promise<void>;
  /** Drop the connection to a computer and make it again (connecting to it if it was not the active one). */
  reconnectHost(hostId: string): Promise<void>;
  /** Call an account machine that is not paired here something else on this phone; empty goes back to its own name. */
  renameAccountMachine(hostId: string, name: string): Promise<void>;
  /** Hide an account machine that is not paired here from this phone's list, or show it again. */
  hideAccountMachine(hostId: string, hidden: boolean): Promise<void>;
  /** Read the session list again; resolves once the list read under way, and any asked for meanwhile, has ended. */
  refreshSessions(): Promise<void>;
  clearError(): void;
}

export interface AppConnectionState {
  connectionStage: ConnectionStage;
  connectionAttempt: number;
  connectionEpoch: number;
  connectionSince: number | null;
  connectionWaiting: boolean;
  online: boolean;
}

export interface AppActions {
  connection: HostConnection;
  api: HostApi;
  hostPool: HostConnectionPool;
  /** Remembered on this phone, as the person's choice. */
  setDashboardMode(mode: DashboardMode): void;
  /** Keep a connection to every machine while a screen that shows them is open; call what it returns when it closes. */
  watchMachines(): () => void;
  refreshNetwork(): void;
  retryConnection(): void;
  signIn(): Promise<void>;
  redeemAccessCode(code: string): Promise<AccessCodeAnswer>;
  cancelAccessCode(): void;
  finishAccessCode(): void;
  signOut(): Promise<void>;
  reauthenticate(): Promise<"signed-in" | "closed" | "other-account" | "no-account">;
  forgetDeletedAccount(): Promise<void>;
  refreshMachines(options?: { force?: boolean }): Promise<void>;
  pairAvailable(host: AccountHost): Promise<void>;
  pairCode(code: string): Promise<void>;
  retryPairing(): Promise<void>;
  connectHost(host: StoredHost): Promise<boolean>;
  disconnectHost(): void;
  forgetHost(hostId: string): Promise<void>;
  renameHost(hostId: string, name: string): Promise<void>;
  reconnectHost(hostId: string): Promise<void>;
  renameAccountMachine(hostId: string, name: string): Promise<void>;
  hideAccountMachine(hostId: string, hidden: boolean): Promise<void>;
  refreshSessions(): Promise<void>;
  clearError(): void;
}

const AppContext = createContext<AppContextValue | null>(null);
const AppConnectionContext = createContext<AppConnectionState | null>(null);
const AppActionsContext = createContext<AppActions | null>(null);
const LOG_KEY = CONNECTION_LOG_STORAGE_KEY;

export function AppProvider({ children }: PropsWithChildren) {
  const device = useMemo(() => currentDeviceDescription(), []);
  const connection = useMemo(() => new HostConnection(device), [device]);
  const api = useMemo(() => new HostApi(connection), [connection]);
  const severalHosts = useRef(false);
  // What the person last chose to look at; null until they choose, undefined until it is read.
  const [chosenMode, setChosenMode] = useState<DashboardMode | null | undefined>(undefined);
  const setDashboardMode = useCallback((mode: DashboardMode) => {
    // Looking at the only machine there is chooses nothing: a second one paired later is still shown beside it.
    const choice = mode === "host" && !severalHosts.current ? null : mode;
    setChosenMode(choice);
    void writeDashboardMode(choice);
  }, []);
  const forgetDashboardMode = useCallback(() => {
    setChosenMode(null);
    void writeDashboardMode(null);
  }, []);
  // How many screens that show every machine are open.
  const [watching, setWatching] = useState(0);
  const watchMachines = useCallback(() => {
    let open = true;
    setWatching((count) => count + 1);
    return () => {
      if (!open) return;
      open = false;
      setWatching((count) => count - 1);
    };
  }, []);
  const foregroundListenersRef = useRef<{
    stage: Set<(stage: ConnectionStage, attempt: number) => void>;
    event: Set<(event: RelayEvent) => void>;
    connected: Set<(kind: "new" | "resumed") => void>;
  }>({ stage: new Set(), event: new Set(), connected: new Set() });
  // Proxy foreground connection for HostConnectionPool so we never attach extra
  // listeners directly on `connection` (preserving single-slot test mocks and
  // avoiding duplicate background/foreground/stop calls).
  const foregroundProxy = useMemo<PoolableConnection>(() => ({
    start: (host, credential) => connection.start(host, credential),
    stop: (reason) => connection.stop(reason),
    restart: (reason, byPerson) => connection.restart(reason, byPerson),
    background: () => connection.background(),
    foreground: () => connection.foreground(),
    networkChanged: (network) => connection.networkChanged(network),
    transport: () => (typeof connection.transport === "function" ? connection.transport() : null),
    onStage: (listener) => {
      foregroundListenersRef.current.stage.add(listener);
      return () => { foregroundListenersRef.current.stage.delete(listener); };
    },
    onEvent: (listener) => {
      foregroundListenersRef.current.event.add(listener);
      return () => { foregroundListenersRef.current.event.delete(listener); };
    },
    onConnected: (listener) => {
      foregroundListenersRef.current.connected.add(listener);
      return () => { foregroundListenersRef.current.connected.delete(listener); };
    },
    subscribe: (method, params, listener) =>
      typeof connection.subscribe === "function"
        ? connection.subscribe(method, params, listener)
        : () => undefined,
    request: (method, params) =>
      typeof connection.request === "function"
        ? connection.request(method, params)
        : Promise.resolve({ ok: false as const, refusal: { code: "unavailable", message: "Unavailable" } }),
    reassemblesFragments: () =>
      typeof connection.reassemblesFragments === "function"
        ? connection.reassemblesFragments()
        : Promise.resolve(false),
    awaitConnected: (ms) =>
      typeof connection.awaitConnected === "function"
        ? connection.awaitConnected(ms)
        : Promise.resolve(false),
  }), [connection]);
  const hostPool = useMemo(
    () =>
      new HostConnectionPool({
        device,
        foreground: { connection: foregroundProxy, api },
        onSecondaryNotification: ({ hostId, event }) => {
          void handleNotificationEvent(hostId, event);
        },
        // The Live Activity counts the sessions that the desk counts: those of every computer the phone is connected to.
        onSecondarySessions: ({ host, sessions, at }) => {
          void syncLiveActivitiesFromSessions({ hostId: host.id, hostName: hostDisplayName(host), sessions, heardAtMs: at });
        },
        onSecondaryGone: (hostId) => { void clearHostLiveActivities(hostId); },
        onSecondaryRefused: (hostId, transport) => { void handleHostCredentialRefusedRef.current(hostId, transport); },
      }),
    [api, device, foregroundProxy],
  );
  useEffect(() => () => { hostPool.dispose(); }, [hostPool]);
  const [ready, setReady] = useState(false);
  const [session, setSessionState] = useState<CloudSession | null>(null);
  const sessionRef = useRef<CloudSession | null>(null);
  const setSession = useCallback((next: CloudSession | null) => {
    sessionRef.current = next;
    setSessionState(next);
  }, []);
  const signingOutRef = useRef(false);
  const reauthenticatingRef = useRef(false);
  /**
   * Monotonic counter bumped on every session lifecycle transition (cold-boot
   * hydration, sign-in, access-code acceptance, sign-out, and rejection teardown)
   * so a stale in-flight background refresh can never overwrite a newer session
   * or re-run teardown after a manual sign-out.
   */
  const sessionGenerationRef = useRef(0);
  const [hosts, setHosts] = useState<StoredHost[]>([]);
  // With more than one machine the work on all of them is shown, until the person looks at one.
  const dashboardMode: DashboardMode = chosenMode === undefined ? "host" : chosenMode ?? (hosts.length > 1 ? "all" : "host");
  useEffect(() => { severalHosts.current = hosts.length > 1; }, [hosts]);
  const watchesAll = dashboardMode === "all" || watching > 0;
  // A machine the person disconnected stays so until they choose it again: showing all machines does not bring it back.
  const [letGo, setLetGo] = useState<ReadonlySet<string>>(() => new Set());
  const takeBack = useCallback((hostId: string) => setLetGo((ids) => (ids.has(hostId) ? new Set([...ids].filter((id) => id !== hostId)) : ids)), []);
  const [accountHosts, setAccountHostsState] = useState<AccountHost[]>([]);
  const accountHostsRef = useRef<AccountHost[]>([]);
  const setAccountHosts = useCallback((next: AccountHost[]) => {
    accountHostsRef.current = next;
    setAccountHostsState(next);
  }, []);
  const [accountMachinePrefs, setAccountMachinePrefs] = useState<AccountMachinePrefs>({});
  const [installationState, setInstallationStateState] = useState<InstallationState>("ready");
  const installationStateRef = useRef<InstallationState>("ready");
  const setInstallationState = useCallback((next: InstallationState) => {
    installationStateRef.current = next;
    setInstallationStateState(next);
  }, []);
  const [activeHost, setActiveHost] = useState<StoredHost | null>(null);
  const activeHostRef = useRef<StoredHost | null>(null);
  const connectingHostRef = useRef<StoredHost | null>(null);
  const selectionGeneration = useRef(0);
  const pendingCredentialHostRef = useRef<StoredHost | null>(null);
  const recoveringHostsRef = useRef<Map<string, Promise<void>>>(new Map());
  const [connectionStage, setConnectionStage] = useState<ConnectionStage>("idle");
  const connectionStageRef = useRef<ConnectionStage>("idle");
  const [connectionAttempt, setConnectionAttempt] = useState(0);
  const [connectionEpoch, setConnectionEpoch] = useState(0);
  const [connectionSince, setConnectionSince] = useState<number | null>(null);
  const connectionWaiting = useWaited(connectionSince);
  // Messages held while not connected go as soon as the phone connects, from whatever screen is open (#983).
  const activeHostId = activeHost?.id;
  useEffect(() => {
    if (connectionStage !== "connected" || !activeHostId) return;
    sendHeldMessages(activeHostId);
    // So do those the computer queued over a connection that is gone.
    return connectPendingSends(activeHostId, api);
  }, [activeHostId, api, connectionStage]);
  const [online, setOnline] = useState(true);
  const onlineRef = useRef(true);
  // NetInfo hands the fresh reading to its listener (below). Any failure (no native module, say) leaves the last one.
  // On iOS it gives back the last reachability callback's reading, not a new one, so it cannot mend a stale reading there.
  const refreshNetwork = useCallback(() => { void Promise.resolve().then(() => NetInfo.refresh()).catch(() => undefined); }, []);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [sessionsRead, setSessionsRead] = useState(false);
  const [sessions, setSessionsState] = useState<SessionSummary[]>([]);
  const sessionsRef = useRef<SessionSummary[]>([]);
  const setSessions = useCallback((next: SessionSummary[]) => {
    sessionsRef.current = next;
    setSessionsState(next);
  }, []);
  const [loadingMachines, setLoadingMachines] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clearError = useCallback(() => setError(null), []);
  const [pairingProgress, setPairingProgress] = useState<PairingProgress | null>(null);
  const [pairingHostName, setPairingHostName] = useState<string | null>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [autoSyncRequest, setAutoSyncRequest] = useState<{ session: CloudSession; generation: number } | null>(null);
  const pairingHostIdsRef = useRef<Set<string>>(new Set());
  const autoPairedAttemptedRef = useRef<Set<string>>(new Set());
  const autoSyncInFlightRef = useRef(false);
  const refreshMachinesInFlightRef = useRef<Promise<void> | null>(null);
  const lastMachinesRefreshAtRef = useRef(0);
  const refusedHandlingRef = useRef<Set<string>>(new Set());
  const handleHostCredentialRefusedRef = useRef<(hostId: string, transport?: "direct" | "relay") => Promise<void>>(async () => undefined);
  // The held sign-in's ticket: in memory only, never in state, a log or storage (PRO-551).
  const held = useRef<AccessHold | null>(null);
  const holds = useRef(0);
  const [accessCode, setAccessCode] = useState<AccessCodeRequest | null>(null);
  /** Where every sign-in ends, whichever way it came back: signed in, or held for an access code. */
  const land = useCallback((result: SignInResult) => {
    // A sign-in again as someone else kept nothing: the screen that asked for it says so.
    if (result.status === "other-account" || result.status === "no-account") return;
    if (result.status === "signed-in") {
      const generation = ++sessionGenerationRef.current;
      held.current = null;
      setAccessCode(null);
      setSession(result.session);
      if (!reauthenticatingRef.current) {
        autoPairedAttemptedRef.current.clear();
        setAutoSyncRequest({ session: result.session, generation });
      }
      return;
    }
    held.current = result.hold;
    setAccessCode({ id: ++holds.current, email: result.hold.email });
  }, [setSession]);

  const loadHosts = useCallback(async (): Promise<StoredHost[]> => {
    const storedHosts = await readHosts();
    setHosts(storedHosts);
    const active = storedHosts.find((host) => host.id === activeHostRef.current?.id);
    if (active) {
      activeHostRef.current = active;
      setActiveHost(active);
    }
    return storedHosts;
  }, []);

  const connectHostRef = useRef<(host: StoredHost, signal?: AbortSignal) => Promise<boolean>>(async () => false);

  /**
   * When a computer authoritatively refuses an automatic account pairing's
   * credential (4401 — e.g. the user turned off "Auto-connect devices on my
   * account" or revoked the phone on desktop), immediately drop its local
   * connection, sessions, caches, and stored pairing so stale local sessions
   * disappear, and mark auto-pair disabled for that host so it will not loop
   * until the user taps Connect or signs in fresh. Explicit QR pairings keep
   * their existing recovery flow untouched.
   *
   * Security: for automatic hosts that have Relay configured, ignore unauthenticated
   * plaintext direct LAN ("direct") 4401 closes so an attacker on shared Wi-Fi
   * cannot spoof a refusal to wipe pairings, caches, or queued messages.
   */
  const handleHostCredentialRefused = useCallback(async (hostId: string, transport: "direct" | "relay" = "relay") => {
    if (refusedHandlingRef.current.has(hostId)) return;
    const active = activeHostRef.current;
    const isActiveHost = active?.id === hostId;
    if (isActiveHost && active.provenance.kind === "automatic" && transport === "direct" && active.relay) {
      return;
    }
    refusedHandlingRef.current.add(hostId);
    const wasActiveAutomatic = isActiveHost && active.provenance.kind === "automatic";
    const activePublicKey = wasActiveAutomatic ? active.publicKeyB64 : null;
    if (wasActiveAutomatic) {
      autoPairedAttemptedRef.current.add(hostId);
      selectionGeneration.current++;
      connectingHostRef.current = null;
      if (pendingCredentialHostRef.current?.id === hostId) pendingCredentialHostRef.current = null;
      connection.stop("credential refused by host");
      activeHostRef.current = null;
      setActiveHost(null);
      setSessions([]);
      setSessionsRead(false);
      setLoadingSessions(false);
      setError(null);
      api.resetConnection(true);
    }
    try {
      const stored = (await readHosts()).find((item) => item.id === hostId);
      // Never touch an explicit QR pairing on disk (even if it replaced an automatic one).
      if (stored && stored.provenance.kind !== "automatic") return;
      if (stored && transport === "direct" && stored.relay) return;
      const isAutomatic = wasActiveAutomatic || stored?.provenance.kind === "automatic";
      if (!isAutomatic) return;
      autoPairedAttemptedRef.current.add(hostId);
      const publicKey = stored?.publicKeyB64 ?? activePublicKey;
      const accountMatch = publicKey
        ? accountHostsRef.current.find((item) => item.hostPublicKeyB64 === publicKey && accountHostIdentityMatches(item))
        : undefined;
      if (accountMatch) autoPairedAttemptedRef.current.add(accountMatch.hostId);
      const prefHostId = accountMatch?.hostId ?? hostId;
      forgetConversationState(JSON.stringify([hostId]).slice(0, -1) + ",");
      await forgetPendingSends(hostId);
      void clearHostLiveActivities(hostId);
      await clearTranscriptCaches(hostId);
      await removeHost(hostId);
      setAccountMachinePrefs(await setAccountMachineAutoPairDisabled(prefHostId, true));
      const remaining = await loadHosts();
      // If another paired computer remains when the active automatic one was revoked,
      // switch to it instead of leaving the user stranded out of Sessions.
      if (wasActiveAutomatic && !activeHostRef.current && remaining.length > 0) {
        const nextHost = remaining
          .filter((item) => !item.disconnectedOnMacAt)
          .sort((a, b) => b.lastConnectedAt - a.lastConnectedAt)[0];
        if (nextHost) void connectHostRef.current(nextHost);
      }
    } finally {
      refusedHandlingRef.current.delete(hostId);
    }
  }, [api, connection, loadHosts, setSessions]);

  useEffect(() => {
    handleHostCredentialRefusedRef.current = handleHostCredentialRefused;
  }, [handleHostCredentialRefused]);

  /**
   * The list shown, and kept for the next open of the app (#983), with the
   * version the Mac gave it: the first read after a launch is then answered
   * with "not modified" when nothing changed (#1283).
   */
  const showSessions = useCallback((host: string, values: SessionSummary[], epoch: number) => {
    if (sessionsRef.current === values) return;
    setSessions(values);
    void writeSaved(host, "summaries", values, epoch);
    const version = api.listVersion("sessions.summaries");
    void writeSaved(host, "summariesVersion", version ? { version, count: values.length } : null, epoch);
  }, [api, setSessions]);

  /** A stored host changed (a name): the list, and the active host when it is that one, follow. */
  const adoptHost = useCallback((next: StoredHost | null) => {
    if (!next) return;
    setHosts((current) => current.map((host) => host.id === next.id ? next : host));
    if (activeHostRef.current?.id === next.id) {
      activeHostRef.current = next;
      setActiveHost(next);
    }
  }, []);

  /**
   * Ask the connected computer what it is called and keep the answer
   * (PRO-87). On every connection: an entry paired as "Paired Mac" gets its
   * real name without pairing again, and a computer renamed since is
   * followed. A name typed on this phone still wins; a desktop too old to
   * answer leaves everything as it was.
   */
  const refreshHostName = useCallback(async () => {
    const host = activeHostRef.current;
    if (!host) return;
    const described = await api.describeHost().catch(() => null);
    // PRO-359: whether a window runs there marks a headless server. A computer too old to say leaves it as it was.
    if (described?.hasWindow != null && activeHostRef.current?.id === host.id && (host.headless !== !described.hasWindow || (described.platform ?? undefined) !== host.platform)) {
      const kept = await setHostKind(host.id, { headless: !described.hasWindow, platform: described.platform });
      if (kept && activeHostRef.current?.id === host.id) adoptHost(kept);
    }
    const name = cleanHostName(described?.name ?? null);
    const current = activeHostRef.current;
    if (!name || current?.id !== host.id || name === current.hostName) return;
    adoptHost(await setHostNames(host.id, { hostName: name }));
  }, [adoptHost, api]);

  const clearRejectedSession = useCallback(async (
    stored: CloudSession,
    expectedGeneration: number,
    signal?: AbortSignal,
  ): Promise<void> => {
    if (signal?.aborted || signingOutRef.current || reauthenticatingRef.current || sessionGenerationRef.current !== expectedGeneration) return;
    const teardownGeneration = ++sessionGenerationRef.current;
    const active = activeHostRef.current;
    const connecting = connectingHostRef.current;
    const isAccountHost = (host: StoredHost | null) =>
      host?.provenance.kind === "automatic" && host.provenance.userId === stored.user.userId;
    // Explicit local pairings use their own device credentials, independent of cloud OAuth;
    // keep an active or connecting explicit Mac intact when a cloud session is rejected.
    const keepExplicitHost =
      (active !== null && !isAccountHost(active)) ||
      (active === null && connecting !== null && !isAccountHost(connecting));

    if (isAccountHost(pendingCredentialHostRef.current) || !keepExplicitHost) {
      pendingCredentialHostRef.current = null;
    }

    if (keepExplicitHost) {
      // Keep the active explicit local Mac's connection, pending sends, and local
      // storage encryption key intact; purge only cloud and automatic-host state.
      setAccountHosts([]);
      setInstallationState("ready");
      forgetConversationState("cloud:");
      const automaticHosts = (await readHosts()).filter((host) => isAccountHost(host));
      for (const host of automaticHosts) {
        forgetConversationState(JSON.stringify([host.id]).slice(0, -1) + ",");
        await forgetPendingSends(host.id);
        void clearHostLiveActivities(host.id);
        await clearTranscriptCaches(host.id);
      }
      await unregisterCloudPushRegistration({ session: stored, remote: false }).catch(() => undefined);
      await signOutPairing(stored);
      if (signal?.aborted || sessionGenerationRef.current !== teardownGeneration) return;
      setSession(null);
      await loadHosts();
      return;
    }

    selectionGeneration.current++;
    connectingHostRef.current = null;
    connection.stop();
    activeHostRef.current = null;
    setActiveHost(null);
    forgetDashboardMode();
    setSessions([]);
    hostPool.syncHosts({ hosts: [], accountHosts: [], foregroundHostId: null });
    api.resetConnection(true);
    void clearAllLiveActivities();
    setAccountHosts([]);
    setInstallationState("ready");
    forgetConversationState("");
    await forgetPendingSends();
    connectionLogStore.reset();
    await AsyncStorage.removeItem(LOG_KEY).catch(() => undefined);
    await clearTranscriptCaches();
    await clearLocalStorageKey();
    await unregisterCloudPushRegistration({ session: stored, remote: false }).catch(() => undefined);
    await signOutPairing(stored);
    if (signal?.aborted || sessionGenerationRef.current !== teardownGeneration) return;
    setSession(null);
    await loadHosts();
  }, [api, connection, forgetDashboardMode, hostPool, loadHosts, setAccountHosts, setInstallationState, setSession, setSessions]);

  const refreshCloudSession = useCallback(async (
    stored: CloudSession,
    options?: { force?: boolean; rejectedToken?: string },
  ): Promise<CloudSession | null> => {
    if (signingOutRef.current) return null;
    const startGeneration = sessionGenerationRef.current;
    // `stored` is this screen's copy; what is refreshed is the stored session, which a refresh elsewhere may have replaced (PRO-600).
    const outcome = options ? await refreshStoredSession(options) : await refreshStoredSession();
    if (signingOutRef.current || sessionGenerationRef.current !== startGeneration) {
      return sessionRef.current;
    }
    if (outcome.status === "rejected") {
      await clearRejectedSession(stored, startGeneration);
      return null;
    }
    if (outcome.status === "unavailable" && !outcome.session) return stored;
    const nextSession = outcome.session ?? stored;
    // Refreshed here or elsewhere: the copy in state is the stored one again, or it would be refreshed with a spent token.
    const current = sessionRef.current ?? stored;
    if (nextSession.accessToken !== current.accessToken || nextSession.refreshToken !== current.refreshToken) setSession(nextSession);
    return nextSession;
  }, [clearRejectedSession, setSession]);

  const restoringSessions = useRef<Promise<void> | null>(null);
  const summariesRun = useRef<Promise<void> | null>(null);
  const summariesDirty = useRef(false);
  /** When the computer that is shown last answered for its sessions. A saved list, shown before that, is no news from it. */
  const heardFrom = useRef<{ hostId: string; at: number } | null>(null);
  const syncActivities = useCallback((values: SessionSummary[]) => {
    const host = activeHostRef.current;
    if (!host || heardFrom.current?.hostId !== host.id) return;
    void syncLiveActivitiesFromSessions({ hostId: host.id, hostName: hostDisplayName(host), sessions: values, heardAtMs: heardFrom.current.at });
  }, []);

  const refreshSessions = useCallback((): Promise<void> => {
    if (!activeHostRef.current) return Promise.resolve();
    summariesDirty.current = true;
    // A read under way reads again when it ends; the caller waits for both.
    if (summariesRun.current) return summariesRun.current;
    const run = (async () => {
      try {
        while (summariesDirty.current && activeHostRef.current) {
          summariesDirty.current = false;
          const host: string = activeHostRef.current.id;
          const generation = selectionGeneration.current;
          const epoch = cacheEpoch(host);
          try {
            // The first conditional read needs the saved version even if the socket won the race with storage.
            if (restoringSessions.current) {
              await restoringSessions.current;
              if (selectionGeneration.current !== generation || activeHostRef.current?.id !== host) continue;
            }
            const heard = () => {
              // The computer answered, so what the Live Activity shows is as true as this, changed or not (`live-activity-group.ts`).
              heardFrom.current = { hostId: host, at: Date.now() };
              syncActivities(sessionsRef.current);
            };
            if (typeof api.summariesWithStatus === "function") {
              const result = await api.summariesWithStatus();
              if (selectionGeneration.current === generation && activeHostRef.current?.id === host) {
                if (result.sessions && connectionStageRef.current === "connected") setSessionsRead(true);
                if (result.notModified && result.sessions === sessionsRef.current) {
                  heard();
                  continue;
                }
                if (result.sessions) {
                  showSessions(host, result.sessions, epoch);
                  heard();
                }
              }
            } else {
              const values = await api.summaries();
              if (values && selectionGeneration.current === generation && activeHostRef.current?.id === host) {
                if (connectionStageRef.current === "connected") setSessionsRead(true);
                showSessions(host, values, epoch);
                heard();
              }
            }
          } catch (cause) {
            // The connection's own failure is shown as the connection state, not as an error (#983).
            if (isTransportError(cause)) connection.reportError("Session list refresh failed", cause);
            // A reconnect may have queued another read while this one was failing.
            else if (!summariesDirty.current && selectionGeneration.current === generation && activeHostRef.current?.id === host) setError(readableError(cause));
          } finally {
            if (selectionGeneration.current === generation && activeHostRef.current?.id === host) setLoadingSessions(false);
          }
        }
      } finally {
        summariesRun.current = null;
      }
    })();
    summariesRun.current = run;
    return run;
  }, [api, connection, showSessions, syncActivities]);

  const recoverHostCredential = useCallback(async (
    host: StoredHost,
    generation: number,
    signal?: AbortSignal,
  ): Promise<
    | { status: "recovered"; host: StoredHost; credential: HostCredential }
    | { status: "offline" }
    | { status: "blocked" }
    | { status: "missing" }
    | { status: "aborted" }
  > => {
    const stale = () => Boolean(signal?.aborted) || generation !== selectionGeneration.current;
    const activeSession = sessionRef.current;
    if (!activeSession || signingOutRef.current) return { status: "missing" };
    const findMatch = (list: readonly AccountHost[]) =>
      list.find((item) => item.hostPublicKeyB64 === host.publicKeyB64 && accountHostIdentityMatches(item)) ?? null;

    const currentSession = await refreshCloudSession(activeSession);
    if (stale()) return { status: "aborted" };
    if (!currentSession) return { status: "missing" };

    let match = findMatch(accountHostsRef.current);
    let state = installationStateRef.current;
    if (state !== "ready" || !match || match.reachability !== "live") {
      const result = await discoverMachines(currentSession);
      if (stale()) return { status: "aborted" };
      setAccountHosts(result.hosts);
      setInstallationState(result.installationState);
      state = result.installationState;
      match = findMatch(result.hosts);
    }
    if (state !== "ready") return { status: "blocked" };
    if (!match || !match.capabilities.includes(ACCOUNT_PAIRING_CAPABILITY)) return { status: "missing" };
    if (match.reachability !== "live") return { status: "offline" };

    let inFlight = recoveringHostsRef.current.get(match.hostId);
    if (!inFlight) {
      const target = match;
      inFlight = pairDiscoveredMachine(currentSession, target, setPairingProgress).finally(() => {
        setPairingProgress(null);
        if (recoveringHostsRef.current.get(target.hostId) === inFlight) recoveringHostsRef.current.delete(target.hostId);
      });
      recoveringHostsRef.current.set(match.hostId, inFlight);
    }
    try {
      await inFlight;
    } catch (cause) {
      await loadHosts().catch(() => undefined);
      throw cause;
    }
    if (stale()) return { status: "aborted" };
    const storedHosts = await readHosts();
    if (stale()) return { status: "aborted" };
    setHosts(storedHosts);
    const updatedHost = storedHosts.find((item) => item.id === match.hostId || item.publicKeyB64 === host.publicKeyB64) ?? host;
    const credential = await readHostCredential(updatedHost.id);
    if (stale()) return { status: "aborted" };
    if (!credential) return { status: "missing" };
    return { status: "recovered", host: updatedHost, credential };
  }, [loadHosts, refreshCloudSession, setAccountHosts, setInstallationState]);

  const connectHost = useCallback(async (host: StoredHost, signal?: AbortSignal) => {
    if (signal?.aborted) return false;
    const generation = ++selectionGeneration.current;
    connectingHostRef.current = host;
    setError(null);
    takeBack(host.id);
    if (activeHostRef.current?.id === host.id) {
      connectingHostRef.current = null;
      if (connectionStageRef.current === "connected") void refreshSessions();
      else if (!["connecting", "reconnecting"].includes(connectionStageRef.current)) connection.restart("the computer was chosen again", true);
      return true;
    }
    try {
      let targetHost = host;
      let list = readSaved(host.id, "summaries", isSummaryList);
      let version = readSaved(host.id, "summariesVersion", isSavedVersion);
      let credential = await readHostCredential(host.id);
      if (signal?.aborted || generation !== selectionGeneration.current) return false;
      if (!credential) {
        const recovery = await recoverHostCredential(host, generation, signal);
        if (signal?.aborted || generation !== selectionGeneration.current || recovery.status === "aborted") return false;
        if (recovery.status === "recovered") {
          targetHost = recovery.host;
          credential = recovery.credential;
          if (targetHost.id !== host.id) {
            list = readSaved(targetHost.id, "summaries", isSummaryList);
            version = readSaved(targetHost.id, "summariesVersion", isSavedVersion);
          }
        } else {
          pendingCredentialHostRef.current = host;
          if (recovery.status === "offline") setError("Open TerminalX on that machine to reconnect it with your account.");
          else if (recovery.status === "missing") setError("The device credential is unavailable. Pair this computer again.");
          return false;
        }
      }
      pendingCredentialHostRef.current = null;
      api.resetConnection(true);
      activeHostRef.current = targetHost;
      if (connectingHostRef.current?.id === host.id) connectingHostRef.current = null;
      setActiveHost(targetHost);
      setSessions([]);
      setSessionsRead(false);
      setLoadingSessions(true);
      const current = (): boolean => !signal?.aborted && activeHostRef.current?.id === targetHost.id && restoringSessions.current === restore;
      const shown = list.then((saved) => {
        if (saved && current()) {
          setSessions(saved);
          setLoadingSessions(false);
        }
        return saved;
      });
      const restore: Promise<void> = Promise.all([shown, version]).then(([saved, revision]) => {
        if (current() && saved && revision && revision.count === saved.length) {
          api.rememberList("sessions.summaries", {}, revision.version, { sessions: saved });
        }
        if (restoringSessions.current === restore) restoringSessions.current = null;
      });
      restoringSessions.current = restore;
      connection.start(targetHost, credential);
      await shown;
      return !signal?.aborted && generation === selectionGeneration.current;
    } catch (cause) {
      if (!signal?.aborted && generation === selectionGeneration.current && !isTransportError(cause)) setError(readableError(cause));
      return false;
    } finally {
      if (generation === selectionGeneration.current) connectingHostRef.current = null;
    }
  }, [api, connection, recoverHostCredential, refreshSessions, setSessions]);

  useEffect(() => {
    connectHostRef.current = connectHost;
  }, [connectHost]);

  const refreshMachines = useCallback(async (options?: { force?: boolean }) => {
    const activeSession = sessionRef.current;
    if (!activeSession) return;
    if (refreshMachinesInFlightRef.current) return refreshMachinesInFlightRef.current;
    const force = options?.force ?? true;
    const now = Date.now();
    if (!force && now - lastMachinesRefreshAtRef.current < 5_000) return;

    const run = (async () => {
      setLoadingMachines(true);
      setError(null);
      let retryHost: StoredHost | null = null;
      try {
        const currentSession = await refreshCloudSession(activeSession);
        if (!currentSession) return;
        const result = await discoverMachines(currentSession);
        lastMachinesRefreshAtRef.current = Date.now();
        setAccountHosts(result.hosts);
        setInstallationState(result.installationState);
        const currentHosts = await loadHosts();
        const pending = pendingCredentialHostRef.current;
        if (pending && !activeHostRef.current && result.installationState === "ready") {
          const match = result.hosts.find((item) => item.hostPublicKeyB64 === pending.publicKeyB64 && accountHostIdentityMatches(item));
          if (match && match.reachability === "live" && match.capabilities.includes(ACCOUNT_PAIRING_CAPABILITY)) {
            retryHost = pending;
          }
        } else if (
          !pending &&
          !activeHostRef.current &&
          !autoSyncInFlightRef.current &&
          pairingHostIdsRef.current.size === 0 &&
          result.installationState === "ready" &&
          currentHosts.length === 0
        ) {
          const prefs = await readAccountMachinePrefs();
          const eligible = eligibleAutoPairHosts({
            accountHosts: result.hosts,
            pairedHosts: currentHosts,
            prefs,
            installationState: result.installationState,
          }).filter((item) => !autoPairedAttemptedRef.current.has(item.hostId));
          if (eligible.length > 0) {
            setAutoSyncRequest({ session: currentSession, generation: sessionGenerationRef.current });
          }
        }
      } catch (cause) {
        setError(readableError(cause));
      } finally {
        if (!autoSyncInFlightRef.current && pairingHostIdsRef.current.size === 0) {
          setLoadingMachines(false);
        }
      }
      if (retryHost && !activeHostRef.current && pendingCredentialHostRef.current?.id === retryHost.id) {
        await connectHost(retryHost);
      }
    })();
    refreshMachinesInFlightRef.current = run;
    try {
      await run;
    } finally {
      if (refreshMachinesInFlightRef.current === run) refreshMachinesInFlightRef.current = null;
    }
  }, [connectHost, loadHosts, refreshCloudSession, setAccountHosts, setInstallationState]);

  useEffect(() => {
    const startup = new AbortController();
    void readAccountMachinePrefs().then((prefs) => { if (!startup.signal.aborted) setAccountMachinePrefs(prefs); }).catch(() => undefined);
    void Promise.all([readSession(), readHosts(), AsyncStorage.getItem(LOG_KEY), readDashboardMode()]).then(async ([storedSession, storedHosts, rawLogs, storedMode]) => {
      if (startup.signal.aborted) return;
      // A choice made while this was read is the newer one.
      setChosenMode((chosen) => (chosen === undefined ? storedMode : chosen));
      const startupSessionGeneration = ++sessionGenerationRef.current;
      setSession(storedSession);
      setHosts(storedHosts);
      if (storedSession) {
        // Refresh the cloud session concurrently in the background so cold boot
        // never blocks local paired-machine connections or UI readiness on slow
        // or offline OAuth refresh requests (up to the 30 s network timeout).
        void refreshStoredSession()
          .then(async (outcome) => {
            if (startup.signal.aborted || signingOutRef.current || sessionGenerationRef.current !== startupSessionGeneration) return;
            if (outcome.status === "rejected") {
              await clearRejectedSession(storedSession, startupSessionGeneration, startup.signal);
              return;
            }
            if (outcome.status === "refreshed" || outcome.status === "fresh") {
              const current = sessionRef.current;
              if (!current || outcome.session.accessToken !== current.accessToken || outcome.session.refreshToken !== current.refreshToken) {
                setSession(outcome.session);
              }
            }
          })
          .catch(() => undefined);
      }
      void recoverPendingPairing({ device })
        .then(() => { if (!startup.signal.aborted) return loadHosts(); })
        // Finished in the background: a connection failure here is retried at the next open, not reported.
        .catch((cause: unknown) => { if (!startup.signal.aborted && !isTransportError(cause)) setError(readableError(cause)); });
      if (rawLogs) {
        try { connectionLogStore.hydrate((JSON.parse(rawLogs) as ConnectionLogEntry[]).slice(-CONNECTION_LOG_CAPACITY)); } catch { /* Ignore a corrupt redacted log. */ }
      }
      const initialUrl = await Linking.getInitialURL();
      if (startup.signal.aborted) return;
      if (!storedSession && initialUrl && isAuthCallbackUrl(initialUrl)) {
        setSigningIn(true);
        try { land(await finishSignIn(initialUrl)); } catch (cause) { setError(readableError(cause)); } finally { setSigningIn(false); }
      }
      if (startup.signal.aborted) return;
      // Saved pairings already hold the pinned key and credential. Resume the
      // most recently connected Mac without another selection or pairing code,
      // unless that Mac disconnected this phone: then the person reconnects (PRO-314).
      const recentHost = storedHosts.reduce<StoredHost | null>((recent, host) =>
        !recent || host.lastConnectedAt > recent.lastConnectedAt ? host : recent, null);
      if (recentHost && !recentHost.disconnectedOnMacAt) await connectHost(recentHost, startup.signal);
      if (startup.signal.aborted) return;
      setReady(true);
    }).catch((cause: unknown) => {
      if (startup.signal.aborted) return;
      setError(readableError(cause));
      setReady(true);
    });
    const linking = Linking.addEventListener("url", ({ url }) => {
      if (!isAuthCallbackUrl(url)) return;
      setSigningIn(true);
      void finishSignIn(url).then(land).catch((cause: unknown) => setError(readableError(cause))).finally(() => setSigningIn(false));
    });
    return () => { startup.abort(); selectionGeneration.current++; connectingHostRef.current = null; restoringSessions.current = null; linking.remove(); };
  }, [clearRejectedSession, connectHost, device, land, loadHosts, setSession]);

  useEffect(() => {
    const catchUp = () => {
      setConnectionEpoch((epoch) => epoch + 1);
      setError(null);
      const started = performance.now();
      const generation = selectionGeneration.current;
      void refreshSessions().then(() => {
        if (generation === selectionGeneration.current && activeHostRef.current) {
          connection.note("info", "Session list refresh", `${Math.round(performance.now() - started)} ms`);
        }
      });
    };
    const stage = connection.onStage((next, attempt) => {
      connectionStageRef.current = next;
      setConnectionStage(next);
      if (next !== "connected") setSessionsRead(false);
      setConnectionAttempt(attempt);
      for (const listener of foregroundListenersRef.current.stage) listener(next, attempt);
      // Counting starts when the phone starts trying; connected, stopped or held on the Mac, it is not trying.
      if (next === "connected" || next === "idle" || next === "disconnected-on-mac") setConnectionSince(null);
      else setConnectionSince((since) => since ?? Date.now());
      if (next === "connected") {
        api.resetConnection();
        catchUp();
        void refreshHostName();
        if (activeHostRef.current) void restoreLocalNotifications(connection, activeHostRef.current.id);
      }
    });
    const log = connection.onLog((entry) => {
      connectionLogStore.append(entry);
    });
    let summariesTimer: ReturnType<typeof setTimeout> | undefined;
    const event = connection.onEvent((message) => {
      for (const listener of foregroundListenersRef.current.event) listener(message);
      if (message.method === "notifications.event" && activeHostRef.current) void handleNotificationEvent(activeHostRef.current.id, message.params);
      if (message.method === "sessions.changed") {
        summariesTimer ??= setTimeout(() => { summariesTimer = undefined; void refreshSessions(); }, 200);
      }
    });
    const resumed = connection.onConnected((kind) => {
      for (const listener of foregroundListenersRef.current.connected) listener(kind);
      // A retained socket has no new connected stage on return from the background.
      if (kind === "resumed") catchUp();
      // The transport has saved lastConnectedAt and any learned endpoints.
      void loadHosts().catch((cause: unknown) => setError(readableError(cause)));
    });
    const refused = connection.onRefused?.((hostId, transport) => {
      void handleHostCredentialRefused(hostId, transport);
    });
    return () => { clearTimeout(summariesTimer); stage(); log(); event(); resumed(); refused?.(); void connectionLogStore.flush(); connection.stop(); };
  }, [api, connection, handleHostCredentialRefused, loadHosts, refreshHostName, refreshSessions]);

  const syncCloudPush = useCallback(
    async (targetSession: CloudSession, tokenOverride?: string) => {
      if (signingOutRef.current) return;
      const settings = await loadNotificationSettings();
      if (signingOutRef.current) return;
      const onUnauthorized = async () => {
        const refreshed = await refreshCloudSession(targetSession, {
          force: true,
          rejectedToken: targetSession.accessToken,
        });
        return refreshed?.accessToken ?? null;
      };
      if (settings.allow) {
        void syncPushLockScreenShow(settings.lockScreen.show);
        await syncCloudPushRegistration({
          session: targetSession,
          settings,
          ...(tokenOverride ? { tokenOverride } : {}),
          onUnauthorized,
        });
        reconcileAllLocalNotifications();
      } else {
        await unregisterCloudPushRegistration({
          session: targetSession,
          onUnauthorized,
        });
      }
    },
    [refreshCloudSession],
  );

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      // The home screen (PRO-50): the connection is told, so that coming back is one quick, quiet resume
      // to the same Mac and session. "inactive" (the app switcher, a system sheet) is not leaving.
      if (state === "background") {
        setLiveNotificationHosts([]);
        void connectionLogStore.flush();
        hostPool.background();
        return connection.background();
      }
      if (state !== "active") return;
      hostPool.foreground();
      // The reading may have gone stale while the app was away (PRO-603).
      refreshNetwork();
      if (session && !signingOutRef.current) {
        void refreshCloudSession(session)
          .then((fresh) => {
            if (!fresh || signingOutRef.current) return;
            return syncCloudPush(fresh);
          })
          .catch((cause: unknown) => setError(readableError(cause)));
      }
      if (!activeHostRef.current) return;
      // Back on screen: the 15 s before the phone says it is waiting count from now, not from when the phone was put away.
      if (connectionStageRef.current !== "connected" && connectionStageRef.current !== "disconnected-on-mac") setConnectionSince(Date.now());
      // Not a return from the background it knew of (the first activation): as before, connect if not connected.
      if (!connection.foreground() && connectionStage !== "connected") connection.restart("the app became active");
    });
    return () => subscription.remove();
  }, [connection, connectionStage, hostPool, refreshCloudSession, refreshNetwork, session, syncCloudPush]);

  // Synchronize HostConnectionPool with paired hosts & dashboard mode (PRO-637).
  // The lightweight connections to the other machines cost battery: they are kept while all machines are shown, or a
  // screen that is about every machine is open, and a person with one machine, or looking at one, has one connection.
  useEffect(() => {
    const fgId = activeHost?.id ?? null;
    const pooledHosts = watchesAll ? hosts.filter((host) => !letGo.has(host.id)) : activeHost ? [activeHost] : [];
    hostPool.syncHosts({
      hosts: pooledHosts,
      accountHosts,
      foregroundHostId: fgId,
    });
    hostPool.setIdle(!watchesAll);
  }, [accountHosts, activeHost, hostPool, hosts, letGo, watchesAll]);

  // Keep the foreground host's sessions and stage mirrored inside the pool without duplicate RPCs.
  useEffect(() => {
    if (!activeHost) return;
    hostPool.updateForegroundSessions(activeHost.id, sessions, connectionStage);
  }, [activeHost, connectionStage, hostPool, sessions]);

  useEffect(() => {
    if (!session) return;
    const activeSession = session;
    const reconcile = () => {
      void syncCloudPush(activeSession).catch(() => undefined);
    };
    reconcile();
    const offSettings = onNotificationSettingsChanged(reconcile);
    const offToken = subscribeCloudPushTokenRotation((token) => {
      if (signingOutRef.current) return;
      void syncCloudPush(activeSession, token).catch(() => undefined);
    });
    return () => {
      offSettings();
      offToken();
    };
  }, [session, syncCloudPush]);

  useEffect(() => {
    void loadNotificationSettings()
      .then((settings) => syncLiveActivitiesForSettings(settings))
      .catch(() => undefined);
    return onNotificationSettingsChanged((settings) => {
      void syncLiveActivitiesForSettings(settings);
      void syncPushLockScreenShow(settings.lockScreen.show);
    });
  }, []);

  // Answered on the desk, in the chat or from a notice: what the notice said is not said of the session's next request.
  useEffect(() => onAnswered(({ hostId, sessionId }) => { void forgetLiveActivityRequest(hostId, sessionId); }), []);

  useEffect(() => {
    // Before what the activity shows runs out it asks the computer, and is renewed only by an answer.
    setLiveActivityRefresher(() => void refreshSessions());
    return () => setLiveActivityRefresher(undefined);
  }, [refreshSessions]);

  // "Send recent sessions ahead of time" (#1283): asked of each connection
  // while the app is on screen, and stopped when it goes to the background.
  const [prefetchOn] = usePrefetchSetting();
  const [foreground, setForeground] = useState(AppState.currentState !== "background");
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "background") setForeground(false);
      else if (state === "active") setForeground(true);
    });
    return () => subscription.remove();
  }, []);
  // Keep foreground notification deduplication synced with hosts that currently
  // have a live WebSocket notification stream so remote APNs banners never
  // double-fire alongside rich E2EE local notifications.
  useEffect(() => {
    const updateLiveHosts = () => {
      if (!foreground) {
        setLiveNotificationHosts([]);
        return;
      }
      const liveIds = new Set<string>();
      if (activeHost && connectionStage === "connected") {
        liveIds.add(activeHost.id);
        if (activeHost.relay?.relayHostId) liveIds.add(activeHost.relay.relayHostId);
      }
      const snapshot = hostPool.getSnapshot();
      for (const entry of Object.values(snapshot.hosts)) {
        if (entry.stage === "connected") {
          liveIds.add(entry.host.id);
          if (entry.host.relay?.relayHostId) liveIds.add(entry.host.relay.relayHostId);
        }
      }
      setLiveNotificationHosts(liveIds);
    };
    updateLiveHosts();
    const unsubscribe = hostPool.subscribe(updateLiveHosts);
    return () => {
      unsubscribe();
      setLiveNotificationHosts([]);
    };
  }, [activeHost, connectionStage, foreground, hostPool]);
  // Chunks a save cut short left behind go on every connect, whatever the prefetch setting (#1340).
  useEffect(() => {
    if (connectionStage !== "connected" || !activeHostId) return;
    void reclaimOrphanChunks(activeHostId).catch(() => undefined);
  }, [activeHostId, connectionEpoch, connectionStage]);
  useEffect(() => {
    if (!prefetchOn || !foreground || connectionStage !== "connected" || !activeHostId) return;
    const host = activeHostId;
    const detach = api.onPrefetched((prefetched) => { if (activeHostRef.current?.id === host) void keepPrefetched(host, prefetched); });
    let started = false;
    let current = true;
    void startPrefetch(api, host).then((value) => { started = value; if (!current && value) void stopPrefetch(api); }).catch(() => undefined);
    return () => {
      current = false;
      detach();
      if (started) void stopPrefetch(api);
    };
  }, [activeHostId, api, connectionEpoch, connectionStage, foreground, prefetchOn]);

  // Changing networks races the paths again, rather than waiting for a dead one to time out (#666).
  useEffect(() => {
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    const applyNetwork = (state: Parameters<typeof phoneNetwork>[0]) => {
      if (!active) return;
      const network = phoneNetwork(state);
      if (!network) return;
      const wasOnline = onlineRef.current;
      onlineRef.current = network.online;
      setOnline(network.online);
      clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
      connection.networkChanged(network);
      hostPool.networkChanged(network);
      if (!wasOnline && network.online) {
        // Returning from offline: clear stale offline/transport errors, retry
        // cloud push registration if it failed while offline, and restart the
        // 15 s waiting clock so screens immediately show "Connecting…".
        setError(null);
        if (sessionRef.current && !signingOutRef.current) {
          void refreshCloudSession(sessionRef.current)
            .then((fresh) => (fresh ? syncCloudPush(fresh) : undefined))
            .catch(() => undefined);
        }
        if (
          activeHostRef.current &&
          connectionStageRef.current !== "connected" &&
          connectionStageRef.current !== "idle" &&
          connectionStageRef.current !== "disconnected-on-mac"
        ) {
          setConnectionSince(Date.now());
          // Android often emits isConnected=true shortly before DHCP/routing finishes; nudge
          // once after a brief settle if the first immediate reconnect attempt hasn't connected.
          recoveryTimer = setTimeout(() => {
            recoveryTimer = undefined;
            if (!active || !onlineRef.current || !activeHostRef.current) return;
            if (
              connectionStageRef.current !== "connected" &&
              connectionStageRef.current !== "idle" &&
              connectionStageRef.current !== "disconnected-on-mac"
            ) {
              refreshNetwork();
              if (typeof connection.retryNow === "function") connection.retryNow();
            }
          }, 1_500);
        }
      }
    };
    const unsubscribe = NetInfo.addEventListener(applyNetwork);
    return () => {
      active = false;
      clearTimeout(recoveryTimer);
      unsubscribe();
    };
  }, [connection, hostPool, refreshCloudSession, refreshNetwork, syncCloudPush]);

  const retryConnection = useCallback(() => {
    if (connectionStageRef.current !== "connected" && connectionStageRef.current !== "disconnected-on-mac") setConnectionSince(Date.now());
    connection.retryNow();
  }, [connection]);

  const signIn = useCallback(async () => {
    setError(null);
    setSigningIn(true);
    try {
      const result = await beginSignIn();
      if (result) land(result);
    } catch (cause) {
      // A Release build logs only errors, so a failed sign-in is still in the device log.
      console.error("[auth] sign-in failed:", readableError(cause));
      setError(readableError(cause));
    } finally {
      setSigningIn(false);
    }
  }, [land]);

  const redeemAccessCode = useCallback(async (code: string): Promise<AccessCodeAnswer> => {
    const hold = held.current;
    if (!hold) return { status: "ticket_dead" };
    let outcome: Awaited<ReturnType<typeof redeemHeldAccessCode>>;
    try {
      outcome = await redeemHeldAccessCode(hold, code);
    } catch (cause) {
      // The session could not be kept in the keychain: the ticket may be spent, and signing in again finds the account.
      return { status: "unanswered", reason: readableError(cause) };
    }
    // The server answered: whatever the last network reading said, the phone is online (PRO-603). Not reached: read again.
    if (outcome.status !== "unanswered" || !REDEEM_NOT_REACHED.has(outcome.reason)) setOnline(true);
    else refreshNetwork();
    if (outcome.status === "accepted") {
      const generation = ++sessionGenerationRef.current;
      if (held.current === hold) held.current = null;
      setError(null);
      setSession(outcome.session);
      autoPairedAttemptedRef.current.clear();
      setAutoSyncRequest({ session: outcome.session, generation });
      return { status: "accepted" };
    }
    if (outcome.status === "ticket_dead" && held.current === hold) held.current = null;
    return outcome;
  }, [refreshNetwork, setSession]);
  const cancelAccessCode = useCallback(() => {
    held.current = null;
    setAccessCode(null);
  }, []);
  const finishAccessCode = useCallback(() => setAccessCode(null), []);

  const endSession = useCallback(async (remote: boolean) => {
    const targetSession = sessionRef.current ?? session;
    if (!targetSession || signingOutRef.current) return;
    sessionGenerationRef.current++;
    signingOutRef.current = true;
    try {
      selectionGeneration.current++;
      connectingHostRef.current = null;
      pendingCredentialHostRef.current = null;
      connection.stop();
      void clearAllLiveActivities();
      activeHostRef.current = null;
      setActiveHost(null);
      forgetDashboardMode();
      forgetConversationState("");
      await forgetPendingSends();
      connectionLogStore.reset();
      await AsyncStorage.removeItem(LOG_KEY).catch(() => undefined);
      await clearTranscriptCaches();
      await clearLocalStorageKey();
      api.resetConnection(true);
      await unregisterCloudPushRegistration({
        session: targetSession,
        remote,
        ...(remote
          ? {
              onUnauthorized: async () => {
                const outcome = await refreshStoredSession({
                  force: true,
                  rejectedToken: targetSession.accessToken,
                });
                return outcome.status === "refreshed" || outcome.status === "fresh"
                  ? outcome.session.accessToken
                  : null;
              },
            }
          : {}),
      }).catch(() => undefined);
      await signOutPairing(targetSession, { remote });
      if (remote) await revokeCloudSession(targetSession);
      else await forgetStoredSession();
      held.current = null;
      setAccessCode(null);
      setAutoSyncRequest(null);
      autoPairedAttemptedRef.current.clear();
      const cleanedPrefs = await clearAccountMachineAutoPairDisabled().catch(() => null);
      if (cleanedPrefs) setAccountMachinePrefs(cleanedPrefs);
      setPairingProgress(null);
      setPairingHostName(null);
      setSession(null);
      setAccountHosts([]);
      setSessions([]);
      hostPool.syncHosts({ hosts: [], accountHosts: [], foregroundHostId: null });
      await loadHosts();
    } finally {
      signingOutRef.current = false;
    }
  }, [api, connection, hostPool, loadHosts, session, setAccountHosts, setSession, setSessions]);
  const signOut = useCallback(() => endSession(true), [endSession]);
  const forgetDeletedAccount = useCallback(() => endSession(false), [endSession]);

  const reauthenticate = useCallback(async (): Promise<"signed-in" | "closed" | "other-account" | "no-account"> => {
    const before = sessionRef.current ?? session;
    if (!before) return "closed";
    reauthenticatingRef.current = true;
    try {
      const result = await beginSignIn({ fresh: true, expectUserId: before.user.userId });
      if (!result) return "closed";
      if (result.status === "no-account") return "no-account";
      if (result.status !== "signed-in") return "other-account";
      land(result);
      // The sign-in this replaced ends; the new one is already the stored one. The replaced one as it was stored: this
      // copy's refresh token may be older than a refresh since, and the server would refuse it without a word.
      void revokeSession(AUTH_CONFIG, result.replaced ?? before);
      return "signed-in";
    } finally {
      reauthenticatingRef.current = false;
    }
  }, [land, session]);

  const pairAvailable = useCallback(async (host: AccountHost) => {
    if (!session || pairingHostIdsRef.current.size > 0) return;
    pairingHostIdsRef.current.add(host.hostId);
    setPairingHostName(host.displayName);
    setLoadingMachines(true);
    setError(null);
    try {
      const currentSession = await refreshCloudSession(session);
      if (!currentSession) return;
      await pairDiscoveredMachine(currentSession, host, setPairingProgress);
      // To pair a machine is to choose it: one that was disconnected before is connected to again.
      takeBack(host.hostId);
      // A name typed on this phone before pairing stays its name once paired.
      const { prefs, taken } = await takeAccountMachinePrefs(host.hostId);
      if (taken?.customName) await setHostNames(host.hostId, { customName: taken.customName });
      setAccountMachinePrefs(prefs);
      const storedHosts = await loadHosts();
      if (!activeHostRef.current) {
        const target = storedHosts.find((item) => item.id === host.hostId || item.publicKeyB64 === host.hostPublicKeyB64);
        if (target && !target.disconnectedOnMacAt) await connectHost(target);
      }
    } catch (cause) {
      setError(readableError(cause));
    } finally {
      pairingHostIdsRef.current.delete(host.hostId);
      setPairingProgress(null);
      setPairingHostName(null);
      setLoadingMachines(false);
    }
  }, [connectHost, loadHosts, refreshCloudSession, session, takeBack]);

  // After a fresh interactive sign-in, automatically discover every computer on
  // the same account, connect any already-paired host, and request pairing for
  // online desktop computers so their sessions appear as soon as approved.
  useEffect(() => {
    if (!autoSyncRequest) return;
    const { session: targetSession, generation } = autoSyncRequest;
    let cancelled = false;
    const stale = () => cancelled || signingOutRef.current || sessionGenerationRef.current !== generation;
    const MAX_AUTO_PAIR_CANDIDATES = 5;
    const MAX_AUTO_PAIR_CONCURRENCY = 3;
    autoSyncInFlightRef.current = true;
    void (async () => {
      setLoadingMachines(true);
      let pairedAny = false;
      let lastError: unknown = null;
      let latestHosts: StoredHost[] = [];
      try {
        const result = await discoverMachines(targetSession);
        if (stale() || !result || !Array.isArray(result.hosts)) return;
        lastMachinesRefreshAtRef.current = Date.now();
        setAccountHosts(result.hosts);
        if (result.installationState) setInstallationState(result.installationState);
        latestHosts = await readHosts();
        if (stale()) return;
        setHosts(latestHosts);
        if (!activeHostRef.current && latestHosts.length > 0) {
          const liveKeys = new Set(result.hosts.filter((h) => h.reachability === "live").map((h) => h.hostPublicKeyB64));
          const preferred = latestHosts
            .filter((item) => !item.disconnectedOnMacAt)
            .sort((a, b) => Number(liveKeys.has(b.publicKeyB64)) - Number(liveKeys.has(a.publicKeyB64)) || b.lastConnectedAt - a.lastConnectedAt)[0];
          if (preferred) await connectHost(preferred);
        }
        if (stale()) return;
        const prefs = await readAccountMachinePrefs();
        if (stale()) return;
        const pairedKeys = new Set(latestHosts.map((item) => item.publicKeyB64));
        // Bound background auto-pair attempts and run with small concurrency so
        // large accounts with many auto-connect-OFF desktops never head-of-line
        // block an auto-connect-ON desktop behind 120-150s timeouts.
        const candidates = eligibleAutoPairHosts({
          accountHosts: result.hosts,
          pairedHosts: latestHosts,
          prefs,
          installationState: result.installationState,
        })
          .filter((host) => !pairingHostIdsRef.current.has(host.hostId) && !autoPairedAttemptedRef.current.has(host.hostId))
          .sort((a, b) => {
            const aTime = a.lastSeenAt ? Date.parse(a.lastSeenAt) || 0 : 0;
            const bTime = b.lastSeenAt ? Date.parse(b.lastSeenAt) || 0 : 0;
            return bTime - aTime;
          })
          .slice(0, MAX_AUTO_PAIR_CANDIDATES);

        let cursor = 0;
        const runWorker = async () => {
          while (!stale()) {
            const host = candidates[cursor++];
            if (!host) return;
            if (pairedKeys.has(host.hostPublicKeyB64)) continue;
            pairingHostIdsRef.current.add(host.hostId);
            autoPairedAttemptedRef.current.add(host.hostId);
            setPairingHostName((prev) => prev ?? host.displayName);
            try {
              await pairDiscoveredMachine(targetSession, host, (progress) => {
                if (!stale()) setPairingProgress({ ...progress, hostName: host.displayName });
              });
              if (stale()) return;
              pairedKeys.add(host.hostPublicKeyB64);
              takeBack(host.hostId);
              const { prefs: nextPrefs, taken } = await takeAccountMachinePrefs(host.hostId);
              if (taken?.customName) await setHostNames(host.hostId, { customName: taken.customName });
              if (!stale()) setAccountMachinePrefs(nextPrefs);
              latestHosts = await readHosts();
              if (stale()) return;
              setHosts(latestHosts);
              pairedAny = true;
              if (!activeHostRef.current) {
                const target = latestHosts.find((item) => item.id === host.hostId || item.publicKeyB64 === host.hostPublicKeyB64);
                if (target && !target.disconnectedOnMacAt) await connectHost(target);
              }
            } catch (cause) {
              lastError = cause;
              if (isNotApprovedPairingError(cause) && !stale()) {
                const nextPrefs = await setAccountMachineAutoPairDisabled(host.hostId, true).catch(() => null);
                if (nextPrefs && !stale()) setAccountMachinePrefs(nextPrefs);
              }
            } finally {
              pairingHostIdsRef.current.delete(host.hostId);
              if (!stale() && pairingHostIdsRef.current.size === 0) {
                setPairingProgress(null);
                setPairingHostName(null);
              }
            }
          }
        };

        const workerCount = Math.min(MAX_AUTO_PAIR_CONCURRENCY, candidates.length);
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        if (stale()) return;
        if (pairedAny) await loadHosts();
        if (!pairedAny && lastError && latestHosts.length === 0) setError(readableError(lastError));
      } catch (cause) {
        if (!stale() && latestHosts.length === 0) setError(readableError(cause));
      } finally {
        autoSyncInFlightRef.current = false;
        if (!stale()) {
          setPairingProgress(null);
          setPairingHostName(null);
          setLoadingMachines(false);
        }
      }
    })();
    return () => {
      cancelled = true;
      autoSyncInFlightRef.current = false;
    };
  }, [autoSyncRequest, connectHost, loadHosts, setAccountHosts, setInstallationState, takeBack]);

  const pairCode = useCallback(async (code: string) => {
    setLoadingMachines(true);
    setError(null);
    try {
      const offer = parsePairingCodeOrThrow(code);
      // The link may say what the computer is called; an older desktop's does not, and the fallback label stays until it does.
      const hostName = cleanHostName(extractPairingNameFromUrl(code));
      const paired = await pairFromOffer({ offer, label: FALLBACK_HOST_LABEL, provenance: { kind: "explicit" }, onProgress: setPairingProgress, device });
      takeBack(paired.id);
      if (pendingCredentialHostRef.current?.id === paired.id || pendingCredentialHostRef.current?.publicKeyB64 === paired.publicKeyB64) pendingCredentialHostRef.current = null;
      if (hostName) await pairingStep("persistence", () => setHostNames(paired.id, { hostName }));
      await pairingStep("persistence", loadHosts);
    } catch (cause) {
      setError(readableError(cause));
      throw cause;
    } finally {
      setPairingProgress(null);
      setLoadingMachines(false);
    }
  }, [device, loadHosts, takeBack]);

  const retryPairing = useCallback(async () => {
    setLoadingMachines(true);
    setError(null);
    try {
      const recovered = await recoverPendingPairing({ onProgress: setPairingProgress, device });
      if (recovered) takeBack(recovered.id);
      await pairingStep("persistence", loadHosts);
    } catch (cause) {
      setError(readableError(cause));
      throw cause;
    } finally {
      setPairingProgress(null);
      setLoadingMachines(false);
    }
  }, [device, loadHosts]);

  const disconnectHost = useCallback(() => {
    const previousHostId = activeHostRef.current?.id;
    if (previousHostId) setLetGo((ids) => new Set([...ids, previousHostId]));
    selectionGeneration.current++;
    connectingHostRef.current = null;
    pendingCredentialHostRef.current = null;
    connection.stop();
    activeHostRef.current = null;
    setActiveHost(null);
    setSessions([]);
    if (previousHostId) void clearHostLiveActivities(previousHostId);
  }, [connection, setSessions]);

  const forgetHost = useCallback(async (hostId: string) => {
    if (pendingCredentialHostRef.current?.id === hostId) pendingCredentialHostRef.current = null;
    // A machine still on the account would be offered again at once under "Available to pair":
    // forgetting it also hides it on this phone (#987). Pairing it again shows it again.
    const forgotten = (await readHosts()).find((host) => host.id === hostId);
    const onAccount = forgotten ? accountHosts.find((host) => host.hostPublicKeyB64 === forgotten.publicKeyB64 && accountHostIdentityMatches(host)) : undefined;
    if (activeHostRef.current?.id === hostId) {
      // Where possible, the computer drops this phone from its paired devices too. It can only be asked
      // over a live connection to it; whatever it answers, the phone forgets it.
      if (connectionStageRef.current === "connected") await api.forgetPairing().catch(() => false);
      disconnectHost();
    }
    forgetConversationState(JSON.stringify([hostId]).slice(0, -1) + ",");
    await forgetPendingSends(hostId);
    void clearHostLiveActivities(hostId);
    await removeHost(hostId);
    if (onAccount) setAccountMachinePrefs(await setAccountMachineHidden(onAccount.hostId, true));
    await loadHosts();
    // Nothing is left to keep disconnected. Only now: while it was still listed, it would have been connected to again.
    takeBack(hostId);
  }, [accountHosts, api, disconnectHost, loadHosts, takeBack]);

  const renameHost = useCallback(async (hostId: string, name: string) => {
    adoptHost(await setHostNames(hostId, { customName: cleanHostName(name) }));
  }, [adoptHost]);

  const reconnectHost = useCallback(async (hostId: string) => {
    setError(null);
    if (activeHostRef.current?.id === hostId) {
      connection.restart("reconnect was chosen", true);
      return;
    }
    const host = (await readHosts()).find((item) => item.id === hostId);
    if (host) await connectHost(host);
  }, [connectHost, connection]);

  const renameAccountMachine = useCallback(async (hostId: string, name: string) => {
    setAccountMachinePrefs(await setAccountMachineName(hostId, name));
  }, []);

  const hideAccountMachine = useCallback(async (hostId: string, hidden: boolean) => {
    setAccountMachinePrefs(await setAccountMachineHidden(hostId, hidden));
  }, []);

  // Worked out from the current pairings, so a machine forgotten here is offered for pairing again at once.
  const availableHosts = useMemo(() => {
    const paired = new Set(hosts.map((host) => host.publicKeyB64));
    return accountHosts.filter((host) => !paired.has(host.hostPublicKeyB64));
  }, [accountHosts, hosts]);

  const connectionState = useMemo<AppConnectionState>(() => ({
    connectionStage, connectionAttempt, connectionEpoch, connectionSince, connectionWaiting, online,
  }), [connectionStage, connectionAttempt, connectionEpoch, connectionSince, connectionWaiting, online]);

  const actions = useMemo<AppActions>(() => ({
    connection, api, hostPool, setDashboardMode, watchMachines, refreshNetwork, retryConnection, signIn, redeemAccessCode, cancelAccessCode, finishAccessCode, signOut, reauthenticate, forgetDeletedAccount, refreshMachines, pairAvailable, pairCode, retryPairing, connectHost, disconnectHost, forgetHost, renameHost, reconnectHost, renameAccountMachine, hideAccountMachine, refreshSessions, clearError,
  }), [connection, api, hostPool, setDashboardMode, watchMachines, refreshNetwork, retryConnection, signIn, redeemAccessCode, cancelAccessCode, finishAccessCode, signOut, reauthenticate, forgetDeletedAccount, refreshMachines, pairAvailable, pairCode, retryPairing, connectHost, disconnectHost, forgetHost, renameHost, reconnectHost, renameAccountMachine, hideAccountMachine, refreshSessions, clearError]);

  const value = useMemo<AppContextValue>(() => ({
    ready, session, hosts, accountHosts, availableHosts, accountMachinePrefs, installationState, activeHost, dashboardMode,
    ...connectionState,
    sessions, loadingSessions, sessionsRead, loadingMachines, error,
    get logs() { return connectionLogStore.getSnapshot(); },
    ...actions,
    signingIn, accessCode, pairingProgress, pairingHostName,
  }), [ready, session, hosts, accountHosts, availableHosts, accountMachinePrefs, installationState, activeHost, dashboardMode, connectionState, sessions, loadingSessions, sessionsRead, loadingMachines, error, actions, signingIn, accessCode, pairingProgress, pairingHostName]);

  return (
    <AppActionsContext.Provider value={actions}>
      <AppConnectionContext.Provider value={connectionState}>
        <AppContext.Provider value={value}>{children}</AppContext.Provider>
      </AppConnectionContext.Provider>
    </AppActionsContext.Provider>
  );
}

export function useApp(): AppContextValue {
  const value = useContext(AppContext);
  if (!value) throw new Error("useApp must be used inside AppProvider");
  return value;
}

export function useAppConnection(): AppConnectionState {
  const value = useContext(AppConnectionContext);
  if (!value) throw new Error("useAppConnection must be used inside AppProvider");
  return value;
}

export function useAppActions(): AppActions {
  const value = useContext(AppActionsContext);
  if (!value) throw new Error("useAppActions must be used inside AppProvider");
  return value;
}

/** An error as a screen may say it: the connection's own failures in plain words, never their raw text or an address (#983). */
const UNREACHABLE = "Couldn’t reach your computer. Check that it is awake and TerminalX is open, then try again.";
const readableError = (value: unknown) => isTransportError(value) ? UNREACHABLE : value instanceof Error ? value.message.replace(/[A-Za-z0-9_-]{32,}/g, "[redacted]") : "Something went wrong";
const isNotApprovedPairingError = (value: unknown): boolean =>
  value instanceof PairingNotApprovedError ||
  (value instanceof PairingFailure && value.category === "not-approved") ||
  (value instanceof Error && value.message === NOT_LET_IN);

const isSummaryList = (value: unknown): value is SessionSummary[] => Array.isArray(value) && value.every(isSessionSummary);
const isSavedVersion = (value: unknown): value is { version: string; count: number } => {
  const saved = value as { version?: unknown; count?: unknown } | null;
  return typeof saved?.version === "string" && saved.version.length <= 128 && Number.isSafeInteger(saved.count);
};
