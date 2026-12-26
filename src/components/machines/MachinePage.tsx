import { useCallback, useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import QRCode from "qrcode";
import { ThisComputer, thisComputer } from "@/lib/platform";
import {
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  ExternalLink,
  Globe,
  QrCode,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { errorMessage } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { refreshPairedMachines } from "@/lib/machineConnections";
import { compareVersions, machineHasFeature } from "@/lib/machineFeatures";
import { useMachineProjects } from "@/lib/machineCatalog";
import { renameMachine } from "@/lib/machinePage";
import {
  SSH_PHONE_PAIR_EVENT,
  SSH_REMOTE_LOGIN_STATUS_EVENT,
  sshApprovePhonePair,
  sshRemoteAccountLogin,
  sshStartPhonePair,
  type SshPhonePairEvent,
  type SshRemoteAccountLoginResult,
  type SshRemoteLoginStatusEvent,
  type SshStartPhonePairResult,
} from "@/lib/sshFleet";
import { useOldCopy } from "@/lib/oldServerCopy";
import { useMachineUpdateEntry, useMachineVersion, type MachineVersionView } from "@/lib/machineUpdate";
import type { MachineUpdateMethod, PairedMachine, SshMachineTransport } from "@/types/machines";
import { MachineIcon, MachineStateMark, isSshTunnelRoute, machineTone, routeText, toneText } from "./connectionStatus";
import { MachinePageAgents, pageCard, pageHeading } from "./MachinePageAgents";
import { MachinePageProjects } from "./MachinePageProjects";
import { MachinePageResources } from "./MachinePageResources";
import { MachinePageHosting } from "./MachinePageHosting";
import { RemoveMachineDialog } from "./RemoveMachineDialog";
import { MachineVersionBanner } from "./MachineUpdate";
import { MachineKeepUpToDate, MachineOldCopy } from "./MachineKeepUpToDate";
import { keyLabel, osLabel, shortDate } from "./machineText";

/**
 * "Connected" on the page and the card (21.02, 21.10); the chip's label
 * otherwise. `state` is the card's shown state (Needs update while anything
 * is hidden) or the page's own connection state, whose banner says what is
 * hidden (21.10).
 */
export function pageStateLabel(view: MachineVersionView, state = view.shownState): string {
  switch (state.state) {
    case "direct":
    case "relay":
      return "Connected";
    case "connecting":
      return "Connecting";
    case "reconnecting":
      return "Reconnecting";
    case "offline":
      return "Offline";
    case "needsUpdate":
      return "Needs update";
    case "updating":
      return "Updating";
    case "accessRemoved":
      return "Access removed";
    case "disconnected":
      return "Disconnected";
    default:
      return "Not connected";
  }
}

const METHOD_TEXT: Record<MachineUpdateMethod, string | null> = { installer: "headless", app: "desktop app", unmanaged: null };

/** The header's line in its parts: what it is and how it is reached, its key label, and when it was paired. */
export function machineMetaParts(view: MachineVersionView, method: MachineUpdateMethod | null): { lead: string; fingerprint: string | null; paired: string } | null {
  const machine = view.machine;
  if (!machine) return null;
  const state = view.state;
  const route =
    state.state === "direct" && isSshTunnelRoute(state.route, machine)
      ? "SSH tunnel"
      : state.state === "direct" || state.state === "relay"
        ? routeText(state.route).replace(/^Through TerminalX Relay$/, "through Relay").replace(/^Direct/, "direct")
        : null;
  return {
    lead: [osLabel(machine.os), method ? METHOD_TEXT[method] : null, route].filter(Boolean).join(" · "),
    fingerprint: keyLabel(machine.machineId),
    paired: `paired ${shortDate(machine.pairedAt)}`,
  };
}

/** "Ubuntu 24.04 · headless · through Relay · fingerprint 3C1E·77A0 · paired Nov 12". */
export function machineMetaLine(view: MachineVersionView, method: MachineUpdateMethod | null): string {
  const parts = machineMetaParts(view, method);
  if (!parts) return "";
  return [parts.lead, parts.fingerprint ? `fingerprint ${parts.fingerprint}` : null, parts.paired].filter(Boolean).join(" · ");
}

/**
 * A machine's page in Settings → Machines (screen 21.10): its name and state,
 * how it is reached, its key label and Rename; the version section saying
 * what is hidden and which side updates (PRO-354); its agents with their
 * sign-ins, Install and Sign in on the machine, and its resources (PRO-350);
 * its projects, with Add a project and Remove project (PRO-351); hosting and
 * SSH Mobile & Anywhere Access; and Remove.
 */
export function MachinePage({ machineId, onBack }: { machineId: string; onBack: () => void }) {
  const view = useMachineVersion(machineId);
  const entry = useMachineUpdateEntry(machineId);
  const copy = useOldCopy(machineId);
  const [renaming, setRenaming] = useState(false);
  const [removing, setRemoving] = useState(false);
  const catalog = useMachineProjects(machineId);
  const machine = view.machine;
  if (!machine) {
    return (
      <div className="grid gap-3" data-testid="machine-page">
        <Breadcrumb name="Machine" onBack={onBack} />
        <p className="text-xs text-muted-foreground">This machine is no longer paired with {thisComputer}.</p>
      </div>
    );
  }
  // The page says how the machine is connected; its version banner says what is hidden (21.10).
  const tone = machineTone(view.state);
  const connected = (view.state.state === "direct" || view.state.state === "relay") && view.granted !== null;
  const meta = machineMetaParts(view, entry.status?.method ?? null);
  // A <=0.2.82 server that already had the newer version installed beside it (`waits`)
  // switches to `method: "installer"` with `available: null`, while `kept` holds the newer version.
  const newerInstalledBeside =
    entry.status?.method === "installer" &&
    !entry.status.available &&
    entry.status.kept.some((version) => compareVersions(version, entry.status!.current) > 0);
  // It cannot update itself, and this computer can reach it over SSH: brought up to date from here, or named why not.
  const oldCopy = !!machine.ssh && (entry.status?.method === "unmanaged" || newerInstalledBeside || copy.phase === "working" || copy.phase === "waits");
  // Install and Sign in on the machine need `machine/4`; without it the agents show and nothing is offered.
  const setupGranted = machineHasFeature(view.granted ?? [], "machine/4") && !!view.granted;
  // Adding and removing projects need `machine/6`; without it the projects are listed and nothing is offered.
  const projectsGranted = machineHasFeature(view.granted ?? [], "machine/6") && !!view.granted;
  // Choosing where it listens needs `machine/9` and a computer that manages it; without them it is shown only.
  const listenGranted = !!view.granted && view.granted.includes("machine/9") && view.client?.connection.state === "connected" && view.client.connection.authority === "manage";
  return (
    <div className="grid min-w-0 grid-cols-1 gap-6" data-testid="machine-page" data-machine={machineId}>
      <div className="grid min-w-0 grid-cols-1 gap-5">
        <Breadcrumb name={machine.name} onBack={onBack} />
        <header className="flex flex-wrap items-center gap-3.5">
          <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-well">
            <MachineIcon machine={machine} className="size-[18px] text-muted-foreground" />
          </span>
          <div className="min-w-0 flex-1">
            {renaming ? (
              <RenameForm machine={machine} onDone={() => setRenaming(false)} />
            ) : (
              <div className="flex min-w-0 items-center gap-2.5">
                <h2 className="truncate text-xl font-semibold leading-7">{machine.name}</h2>
                <span className={cn("flex shrink-0 items-center gap-1.5 text-xs", toneText(tone))} data-testid="machine-page-state" data-state={view.state.state}>
                  <MachineStateMark state={view.state} />
                  {pageStateLabel(view, view.state)}
                </span>
              </div>
            )}
            {meta && (
              <div className="truncate text-xs text-muted-foreground" data-testid="machine-page-meta">
                {meta.lead}
                {meta.lead && " · "}
                {meta.fingerprint && (
                  <>
                    fingerprint{" "}
                    <span className="font-mono text-xs" title="A label for the machine’s key. Pairing compares a separate four-group fingerprint.">
                      {meta.fingerprint}
                    </span>
                    {" · "}
                  </>
                )}
                {meta.paired}
              </div>
            )}
          </div>
          {!renaming && (
            <Button size="sm" variant="outline" className="shrink-0 self-start" onClick={() => setRenaming(true)}>
              Rename
            </Button>
          )}
        </header>
        <MachineVersionBanner machineId={machineId} view={view} />
      </div>
      <MachinePageAgents machine={machine} client={view.client} connected={connected} setupGranted={setupGranted} />
      <MachinePageProjects machine={machine} client={view.client} connected={connected} manage={projectsGranted} projects={catalog.projects} ready={catalog.entry?.source === "live"} />
      <MachinePageResources name={machine.name} client={view.client} connected={connected} />
      {oldCopy ? <MachineOldCopy machine={machine} client={view.client} /> : connected && <MachineKeepUpToDate machineId={machineId} view={view} />}
      <MachinePageHosting name={machine.name} client={view.client} connected={connected} manage={listenGranted} />
      {machine.ssh && <MachineAnywhereAccessSection machine={machine} ssh={machine.ssh} />}
      <section className="flex flex-wrap items-center gap-4 border-t border-hairline pt-4 sm:gap-6" data-testid="machine-remove" aria-label="Remove this machine">
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium">Remove this machine</div>
          <p className="mt-0.5 text-xs text-muted-foreground">{ThisComputer} stops operating {machine.name} and forgets its credential. Sessions on {machine.hasWindow === false ? "the server" : machine.name} stay there.</p>
        </div>
        <Button size="sm" variant="outline" className="shrink-0 border-destructive/60 text-destructive hover:bg-destructive/10" onClick={() => setRemoving(true)}>
          Remove
        </Button>
      </section>
      <RemoveMachineDialog machine={removing ? machine : null} onClose={() => setRemoving(false)} onRemoved={onBack} />
    </div>
  );
}

type RemoteLoginUiState =
  | { phase: "idle" }
  | { phase: "starting" }
  | { phase: "waiting"; result: SshRemoteAccountLoginResult }
  | { phase: "authenticated"; account: string | null }
  | { phase: "error"; message: string };

/**
 * Mobile & Anywhere Access card for SSH-backed VMs:
 * - 1-click "Enable Relay & Anywhere Access" (remote device-code login while staying loopback-only).
 * - 1-click "Pair Phone (QR)" modal (remote QR offer + incoming device fingerprint + Allow/Decline).
 */
function MachineAnywhereAccessSection({ machine, ssh }: { machine: PairedMachine; ssh: SshMachineTransport }) {
  const [loginState, setLoginState] = useState<RemoteLoginUiState>(() =>
    machine.relay ? { phase: "authenticated", account: null } : { phase: "idle" },
  );
  const [copiedCode, setCopiedCode] = useState(false);
  const [phoneModalOpen, setPhoneModalOpen] = useState(false);
  const copyTimer = useRef<number | null>(null);

  useEffect(() => () => void (copyTimer.current != null && window.clearTimeout(copyTimer.current)), []);

  const activeLoginId = loginState.phase === "waiting" ? loginState.result.loginId : null;

  useEffect(() => {
    if (!activeLoginId) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void listen<SshRemoteLoginStatusEvent>(SSH_REMOTE_LOGIN_STATUS_EVENT, (event) => {
      if (!active || event.payload?.loginId !== activeLoginId) return;
      if (event.payload.status === "authenticated") {
        setLoginState({ phase: "authenticated", account: event.payload.account ?? null });
        void refreshPairedMachines();
      } else if (event.payload.status === "error") {
        setLoginState({ phase: "error", message: event.payload.message?.trim() || "Remote sign-in failed." });
      }
    })
      .then((fn) => {
        if (active) unlisten = fn;
        else fn();
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unlisten?.();
    };
  }, [activeLoginId]);

  const startRemoteLogin = async () => {
    setLoginState({ phase: "starting" });
    try {
      const result = await sshRemoteAccountLogin({
        target: ssh.target,
        sshPort: ssh.sshPort ?? null,
        identityFile: ssh.identityFile ?? null,
        configPath: ssh.configPath ?? null,
        remotePort: ssh.remotePort,
        machineId: machine.machineId,
      });
      if (result.alreadyAuthenticated) {
        setLoginState({ phase: "authenticated", account: result.account ?? null });
        void refreshPairedMachines();
        return;
      }
      setLoginState({ phase: "waiting", result });
      const uri = result.verificationUriComplete ?? result.verificationUri;
      if (uri) {
        void openExternalWebUrl(uri).catch(() => undefined);
      }
    } catch (err) {
      setLoginState({ phase: "error", message: errorMessage(err) });
    }
  };

  const copyUserCode = async (code: string) => {
    try {
      await copyText(code);
    } catch {
      return;
    }
    setCopiedCode(true);
    if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopiedCode(false), 1500);
  };

  return (
    <section
      className="grid gap-2.5"
      data-testid="machine-anywhere-access"
      aria-label="Mobile & Anywhere Access"
    >
      <h3 className={pageHeading}>Mobile &amp; Anywhere Access</h3>
      <div className={cn(pageCard, "divide-y divide-hairline")}>
        <div className="grid gap-2.5 px-3.5 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <span className="grid size-8 shrink-0 place-items-center rounded-md bg-well">
              <Globe className="size-4 text-muted-foreground" aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-xs font-medium text-foreground">Relay &amp; Anywhere Access</div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                Sign {machine.name} into your TerminalX account so it joins end-to-end encrypted Relay and Account Directory while staying loopback-only with zero public ports.
              </p>
            </div>
            {loginState.phase === "authenticated" ? (
              <span
                data-testid="ssh-relay-enabled-badge"
                className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-add"
              >
                <CheckCircle2 className="size-3.5" aria-hidden />
                {loginState.account ? `Signed in (${loginState.account})` : "Relay enabled"}
              </span>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={loginState.phase === "starting"}
                onClick={() => void startRemoteLogin()}
                data-testid="ssh-enable-relay-button"
                className="shrink-0"
              >
                {loginState.phase === "starting" ? <ProcessingMark size="icon" tone="current" decorative /> : <Globe />}
                Enable Relay &amp; Anywhere Access
              </Button>
            )}
          </div>

          {loginState.phase === "waiting" && (
            <div
              role="status"
              data-testid="ssh-remote-login-code"
              className="grid gap-2 rounded-lg border border-hairline bg-well px-3 py-2.5 text-xs sm:ml-11"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-muted-foreground">
                  Approve sign-in in your browser using this code:
                </span>
                {(loginState.result.verificationUriComplete ?? loginState.result.verificationUri) && (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => {
                      const uri = loginState.result.verificationUriComplete ?? loginState.result.verificationUri;
                      if (uri) void openExternalWebUrl(uri).catch(() => undefined);
                    }}
                    className="h-6 shrink-0 gap-1 px-2 text-xs"
                  >
                    <ExternalLink className="size-3" /> Open browser
                  </Button>
                )}
              </div>
              {loginState.result.userCode && (
                <div className="flex items-center gap-2">
                  <code
                    data-testid="ssh-remote-login-user-code"
                    className="rounded-md border border-hairline bg-background px-2.5 py-1 font-mono text-sm font-semibold tracking-wider text-foreground"
                  >
                    {loginState.result.userCode}
                  </code>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => void copyUserCode(loginState.result.userCode!)}
                    aria-label={copiedCode ? "Code copied" : "Copy verification code"}
                    className="h-6 gap-1 px-2 text-xs"
                  >
                    {copiedCode ? <Check className="size-3 text-add" /> : <Copy className="size-3" />}
                    {copiedCode ? "Copied" : "Copy"}
                  </Button>
                  <span className="ml-auto inline-flex items-center gap-1.5 text-muted-foreground">
                    <ProcessingMark tone="current" decorative className="size-3" /> Waiting for approval…
                  </span>
                </div>
              )}
            </div>
          )}

          {loginState.phase === "error" && (
            <p role="alert" className="text-xs text-destructive sm:ml-11">
              {loginState.message}
            </p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3 px-3.5 py-3">
          <span className="grid size-8 shrink-0 place-items-center rounded-md bg-well">
            <Smartphone className="size-4 text-muted-foreground" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium text-foreground">Pair a phone</div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              Scan a QR code from TerminalX on iOS to monitor and steer coding sessions on {machine.name} from anywhere.
            </p>
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setPhoneModalOpen(true)}
            data-testid="ssh-pair-phone-button"
            className="shrink-0"
          >
            <QrCode /> Pair Phone (QR)
          </Button>
        </div>
      </div>

      {phoneModalOpen && (
        <SshPairPhoneModal
          machine={machine}
          ssh={ssh}
          loginState={loginState}
          copiedCode={copiedCode}
          onEnableRelay={startRemoteLogin}
          onCopyUserCode={copyUserCode}
          onClose={() => setPhoneModalOpen(false)}
        />
      )}
    </section>
  );
}

function extractPairingCode(link: string, fallbackCode?: string): string | null {
  const trimmed = link.trim();
  if (trimmed) {
    try {
      const parsed = new URL(trimmed);
      const param = parsed.searchParams.get("code");
      if (param) return param;
    } catch {
      const match = /[?&]code=([^&]+)/.exec(trimmed);
      if (match?.[1]) {
        try {
          return decodeURIComponent(match[1]);
        } catch {
          return match[1];
        }
      }
    }
  }
  const code = fallbackCode?.trim();
  return code || null;
}

function decodeBase64UrlJson(encoded: string): Record<string, unknown> | null {
  const normalized = encoded.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!normalized) return null;
  const padLen = (4 - (normalized.length % 4)) % 4;
  try {
    const binary = atob(normalized + "=".repeat(padLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    host.startsWith("127.") ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host === "::"
  );
}

function isReachableUrl(value: unknown): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value.trim());
    if (parsed.port === "0") return false;
    return !isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Returns true when a phone pairing offer only advertises loopback / port-0
 * endpoints (such as `ws://127.0.0.1:0` on a loopback-only SSH VM) and has no
 * reachable Relay URL.
 */
export function isLoopbackOnlyPairingOffer(
  offer: Pick<SshStartPhonePairResult, "link" | "code">,
): boolean {
  const rawCode = extractPairingCode(offer.link, offer.code);
  if (!rawCode) return false;
  const payload = decodeBase64UrlJson(rawCode);
  if (!payload) return false;

  const relay = payload.relay;
  if (typeof relay === "string" && isReachableUrl(relay)) return false;
  if (relay && typeof relay === "object") {
    const relayObj = relay as Record<string, unknown>;
    if (isReachableUrl(relayObj.cellUrl) || isReachableUrl(relayObj.directorUrl)) {
      return false;
    }
  }

  const endpoints: string[] = [];
  if (typeof payload.endpoint === "string" && payload.endpoint.trim()) {
    endpoints.push(payload.endpoint.trim());
  }
  if (Array.isArray(payload.directEndpoints)) {
    for (const entry of payload.directEndpoints) {
      if (typeof entry === "string" && entry.trim()) endpoints.push(entry.trim());
    }
  }
  if (endpoints.length === 0) return false;

  return endpoints.every((endpoint) => !isReachableUrl(endpoint));
}

type PhonePairModalState =
  | { phase: "loading" }
  | { phase: "offer"; session: SshStartPhonePairResult }
  | {
      phase: "pending";
      session: SshStartPhonePairResult;
      fingerprint: string;
      deviceName: string;
      approving: boolean;
    }
  | { phase: "approved"; message?: string | null }
  | { phase: "error"; message: string };

function SshPairPhoneModal({
  machine,
  ssh,
  loginState,
  copiedCode,
  onEnableRelay,
  onCopyUserCode,
  onClose,
}: {
  machine: PairedMachine;
  ssh: SshMachineTransport;
  loginState: RemoteLoginUiState;
  copiedCode: boolean;
  onEnableRelay: () => Promise<void>;
  onCopyUserCode: (code: string) => Promise<void>;
  onClose: () => void;
}) {
  const [state, setState] = useState<PhonePairModalState>({ phase: "loading" });
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [showLoopbackAnyway, setShowLoopbackAnyway] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const prevLoginPhase = useRef(loginState.phase);

  useEffect(() => () => void (copyTimer.current != null && window.clearTimeout(copyTimer.current)), []);

  const startSession = useCallback(async () => {
    setState({ phase: "loading" });
    setQrDataUrl(null);
    try {
      const session = await sshStartPhonePair({
        target: ssh.target,
        sshPort: ssh.sshPort ?? null,
        identityFile: ssh.identityFile ?? null,
        configPath: ssh.configPath ?? null,
        remotePort: ssh.remotePort,
        machineId: machine.machineId,
      });
      setState({ phase: "offer", session });
    } catch (err) {
      setState({ phase: "error", message: errorMessage(err) });
    }
  }, [machine.machineId, ssh.configPath, ssh.identityFile, ssh.remotePort, ssh.sshPort, ssh.target]);

  useEffect(() => {
    void startSession();
  }, [startSession]);

  useEffect(() => {
    const previous = prevLoginPhase.current;
    prevLoginPhase.current = loginState.phase;
    if (previous !== "authenticated" && loginState.phase === "authenticated") {
      setShowLoopbackAnyway(false);
      void startSession();
    }
  }, [loginState.phase, startSession]);

  const activeSession =
    state.phase === "offer" || state.phase === "pending" ? state.session : null;

  useEffect(() => {
    if (!activeSession?.link) return;
    let live = true;
    void QRCode.toDataURL(activeSession.link, { errorCorrectionLevel: "M", margin: 4, scale: 8 })
      .then((url) => {
        if (live) setQrDataUrl(url);
      })
      .catch(() => {
        if (live) setQrDataUrl(null);
      });
    return () => {
      live = false;
    };
  }, [activeSession?.link]);

  useEffect(() => {
    if (!activeSession) return;
    const sessionId = activeSession.sessionId;
    let live = true;
    let unlisten: (() => void) | null = null;
    void listen<SshPhonePairEvent>(SSH_PHONE_PAIR_EVENT, (event) => {
      if (!live || event.payload?.sessionId !== sessionId) return;
      const payload = event.payload;
      if (payload.event === "pending") {
        setState((prev) =>
          prev.phase === "offer" || prev.phase === "pending"
            ? {
                phase: "pending",
                session: prev.session,
                fingerprint: payload.fingerprint ?? "",
                deviceName: payload.deviceName?.trim() || "TerminalX Mobile",
                approving: false,
              }
            : prev,
        );
      } else if (payload.event === "approved") {
        setState({ phase: "approved", message: payload.message ?? null });
      } else if (payload.event === "rejected") {
        setState({ phase: "error", message: payload.message ?? "Phone pairing request was declined." });
      } else if (payload.event === "expired") {
        setState({ phase: "error", message: payload.message ?? "Pairing code expired. Generate a new code to try again." });
      } else if (payload.event === "error") {
        setState({ phase: "error", message: payload.message ?? "Phone pairing failed." });
      }
    })
      .then((fn) => {
        if (live) unlisten = fn;
        else fn();
      })
      .catch(() => undefined);
    return () => {
      live = false;
      unlisten?.();
    };
  }, [activeSession]);

  const decide = async (approve: boolean) => {
    if (state.phase !== "pending") return;
    const sessionId = state.session.sessionId;
    setState({ ...state, approving: true });
    try {
      const res = await sshApprovePhonePair({ sessionId, approve });
      if (approve && res.approved) {
        setState({ phase: "approved", message: res.message });
      } else if (!approve) {
        setState({ phase: "error", message: res.message ?? "Pairing request declined." });
      } else {
        setState({ phase: "error", message: res.message ?? "Could not approve phone pairing." });
      }
    } catch (err) {
      setState({ phase: "error", message: errorMessage(err) });
    }
  };

  const copyPairingLink = async (link: string) => {
    try {
      await copyText(link);
    } catch {
      return;
    }
    setCopiedLink(true);
    if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopiedLink(false), 1500);
  };

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        width="max-w-[440px]"
        showClose={false}
        className="gap-0 rounded-2xl p-6"
        data-testid="ssh-pair-phone-modal"
      >
        <header className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <Smartphone className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <DialogTitle className="truncate text-base font-semibold text-foreground">
              Pair phone with {machine.name}
            </DialogTitle>
          </div>
          <DialogClose asChild>
            <Button variant="ghost" size="icon-xs" aria-label="Close" className="text-muted-foreground hover:text-foreground">
              <X />
            </Button>
          </DialogClose>
        </header>
        <DialogDescription className="mt-1.5 text-xs text-muted-foreground">
          Scan with TerminalX on your phone. Verify the fingerprint below before allowing access.
        </DialogDescription>

        <div className="mt-4 grid min-w-0 gap-3">
          {state.phase === "loading" && (
            <div className="flex h-[220px] flex-col items-center justify-center gap-2 rounded-xl border border-hairline bg-well text-xs text-muted-foreground">
              <ProcessingMark tone="current" decorative className="size-5" />
              <span>Starting phone pairing on {machine.name}…</span>
            </div>
          )}

          {state.phase === "offer" && (() => {
            const loopbackOnly = isLoopbackOnlyPairingOffer(state.session);
            if (loopbackOnly && !showLoopbackAnyway) {
              return (
                <div
                  data-testid="ssh-phone-loopback-callout"
                  className="grid gap-3 rounded-xl border border-hairline-strong bg-well px-4 py-4 text-xs"
                >
                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-md bg-background text-muted-foreground">
                      <Globe className="size-4" aria-hidden />
                    </span>
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="font-medium text-foreground">Enable Relay to pair your phone</div>
                      <p className="text-muted-foreground">
                        This machine is locked to loopback-only SSH mode. Enable Relay &amp; Anywhere Access so your phone can connect securely from anywhere.
                      </p>
                    </div>
                  </div>

                  {loginState.phase === "waiting" ? (
                    <div
                      role="status"
                      data-testid="ssh-phone-relay-login-code"
                      className="grid gap-2 rounded-lg border border-hairline bg-background px-3 py-2.5 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-muted-foreground">
                          Approve sign-in in your browser using this code:
                        </span>
                        {(loginState.result.verificationUriComplete ?? loginState.result.verificationUri) && (
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            onClick={() => {
                              const uri = loginState.result.verificationUriComplete ?? loginState.result.verificationUri;
                              if (uri) void openExternalWebUrl(uri).catch(() => undefined);
                            }}
                            className="h-6 shrink-0 gap-1 px-2 text-xs"
                          >
                            <ExternalLink className="size-3" /> Open browser
                          </Button>
                        )}
                      </div>
                      {loginState.result.userCode && (
                        <div className="flex items-center gap-2">
                          <code
                            data-testid="ssh-phone-relay-user-code"
                            className="rounded-md border border-hairline bg-well px-2.5 py-1 font-mono text-sm font-semibold tracking-wider text-foreground"
                          >
                            {loginState.result.userCode}
                          </code>
                          <Button
                            type="button"
                            size="xs"
                            variant="ghost"
                            onClick={() => void onCopyUserCode(loginState.result.userCode!)}
                            aria-label={copiedCode ? "Code copied" : "Copy verification code"}
                            className="h-6 gap-1 px-2 text-xs"
                          >
                            {copiedCode ? <Check className="size-3 text-add" /> : <Copy className="size-3" />}
                            {copiedCode ? "Copied" : "Copy"}
                          </Button>
                          <span className="ml-auto inline-flex items-center gap-1.5 text-muted-foreground">
                            <ProcessingMark tone="current" decorative className="size-3" /> Waiting…
                          </span>
                        </div>
                      )}
                    </div>
                  ) : (
                    <Button
                      type="button"
                      size="sm"
                      variant="accent"
                      disabled={loginState.phase === "starting"}
                      onClick={() => void onEnableRelay()}
                      data-testid="ssh-phone-enable-relay-button"
                      className="w-full"
                    >
                      {loginState.phase === "starting" ? <ProcessingMark size="icon" tone="current" decorative /> : <Globe />}
                      Enable Relay &amp; Anywhere Access
                    </Button>
                  )}

                  {loginState.phase === "error" && (
                    <p role="alert" className="text-xs text-destructive">
                      {loginState.message}
                    </p>
                  )}

                  <div className="flex justify-center pt-0.5">
                    <button
                      type="button"
                      onClick={() => setShowLoopbackAnyway(true)}
                      data-testid="ssh-phone-show-loopback-toggle"
                      className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                    >
                      Show loopback QR anyway
                    </button>
                  </div>
                </div>
              );
            }
            return (
              <div className="grid w-full min-w-0 justify-items-center gap-3">
                <div
                  data-testid="ssh-phone-qr-box"
                  className="flex size-[216px] items-center justify-center overflow-hidden rounded-xl bg-white p-1.5"
                >
                  {qrDataUrl ? (
                    <img
                      src={qrDataUrl}
                      alt={`Phone pairing QR code for ${machine.name}`}
                      className="size-full"
                    />
                  ) : (
                    <ProcessingMark decorative className="size-5 text-black/50" />
                  )}
                </div>
                <div className="flex w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-md border border-hairline bg-well px-2.5 py-1.5 font-mono text-xs text-foreground">
                  <code className="min-w-0 flex-1 truncate" title={state.session.link}>
                    {state.session.link}
                  </code>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={() => void copyPairingLink(state.session.link)}
                    aria-label={copiedLink ? "Pairing link copied" : "Copy pairing link"}
                    className="h-6 shrink-0 gap-1 px-2 text-xs"
                  >
                    {copiedLink ? <Check className="size-3 text-add" /> : <Copy className="size-3" />}
                    {copiedLink ? "Copied" : "Copy"}
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Waiting for your phone to scan this QR code…
                </p>
                {loopbackOnly && (
                  <button
                    type="button"
                    onClick={() => setShowLoopbackAnyway(false)}
                    className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
                  >
                    Back to Relay setup
                  </button>
                )}
              </div>
            );
          })()}

          {state.phase === "pending" && (
            <div
              data-testid="ssh-phone-pair-pending"
              className="grid gap-3 rounded-xl border border-hairline-strong bg-raised/70 p-4 text-xs"
            >
              <div className="flex items-start gap-2.5">
                <ShieldCheck className="mt-0.5 size-4 shrink-0 text-info" aria-hidden />
                <div className="min-w-0 flex-1">
                  <div className="font-semibold text-foreground">{state.deviceName} wants to pair</div>
                  <p className="mt-0.5 text-muted-foreground">
                    Confirm this fingerprint matches the one shown on your phone:
                  </p>
                </div>
              </div>
              <div
                data-testid="ssh-phone-pair-fingerprint"
                className="rounded-lg border border-hairline bg-well px-3 py-2 text-center font-mono text-sm font-semibold tracking-wider text-foreground"
              >
                {state.fingerprint}
              </div>
              <div className="flex items-center justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={state.approving}
                  onClick={() => void decide(false)}
                >
                  Decline
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="accent"
                  disabled={state.approving}
                  onClick={() => void decide(true)}
                  data-testid="ssh-phone-pair-allow"
                >
                  {state.approving ? <ProcessingMark size="icon" tone="current" decorative /> : null} Allow
                </Button>
              </div>
            </div>
          )}

          {state.phase === "approved" && (
            <div
              role="status"
              data-testid="ssh-phone-pair-approved"
              className="grid justify-items-center gap-2.5 rounded-xl border border-hairline bg-well px-4 py-6 text-center text-xs"
            >
              <CheckCircle2 className="size-7 text-add" aria-hidden />
              <div className="text-sm font-semibold text-foreground">Phone paired</div>
              <p className="text-muted-foreground">
                {state.message || `Your phone can now operate ${machine.name} over end-to-end encrypted Relay.`}
              </p>
              <Button type="button" size="sm" variant="outline" onClick={onClose} className="mt-1">
                Done
              </Button>
            </div>
          )}

          {state.phase === "error" && (
            <div role="alert" className="grid gap-3 rounded-xl border border-pill-error-border bg-pill-error-bg p-3.5 text-xs text-destructive">
              <p className="break-words">{state.message}</p>
              <div className="flex justify-end gap-2">
                <Button type="button" size="xs" variant="outline" onClick={onClose}>
                  Close
                </Button>
                <Button type="button" size="xs" variant="outline" onClick={() => void startSession()}>
                  <RefreshCw className="size-3" /> Try again
                </Button>
              </div>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Rename in place of the name: Enter or Save keeps it, Escape or Cancel leaves it. */
function RenameForm({ machine, onDone }: { machine: PairedMachine; onDone: () => void }) {
  const [draft, setDraft] = useState(machine.name);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const typed = draft.trim();
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await renameMachine(machine.machineId, typed);
      await refreshPairedMachines();
      onDone();
    } catch (e) {
      setError(errorMessage(e));
      setSaving(false);
    }
  };
  return (
    <form
      className="grid gap-1"
      data-testid="machine-rename"
      onSubmit={(event) => {
        event.preventDefault();
        if (typed && typed !== machine.name) void save();
      }}
    >
      <div className="flex items-center gap-2">
        <input
          autoFocus
          aria-label="Machine name"
          value={draft}
          maxLength={80}
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") onDone();
          }}
          className="h-8 w-64 min-w-0 rounded-md border border-hairline bg-background px-2 text-sm outline-none focus:border-border"
        />
        <Button type="submit" size="sm" variant="secondary" disabled={saving || !typed || typed === machine.name}>
          {saving ? <ProcessingMark size="icon" tone="current" decorative /> : null} Save
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={onDone}>
          Cancel
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}

function Breadcrumb({ name, onBack }: { name: string; onBack: () => void }) {
  return (
    <nav className="flex items-center gap-1.5 text-xs" aria-label="Breadcrumb">
      <button type="button" className="text-muted-foreground hover:text-foreground" onClick={onBack}>
        Machines
      </button>
      <ChevronRight className="size-3 text-faint" aria-hidden />
      <span className="truncate text-foreground" aria-current="page">
        {name}
      </span>
    </nav>
  );
}
