import { useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { ThisComputer, thisComputer } from "@/lib/platform";
import {
  Check,
  CheckCircle2,
  ChevronRight,
  Copy,
  ExternalLink,
  Globe,
  QrCode,
  Smartphone,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { errorMessage, type CloudWorkspaceConnection } from "@/lib/api";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { machineConnection, refreshPairedMachines, useMachineConnections } from "@/lib/machineConnections";
import { compareVersions, machineHasFeature } from "@/lib/machineFeatures";
import { useMachineProjects } from "@/lib/machineCatalog";
import { renameMachine } from "@/lib/machinePage";
import { pairedPhoneRoad, sshPhoneRoad, type PhonePairRoad } from "@/lib/machinePhonePairing";
import {
  SSH_REMOTE_LOGIN_STATUS_EVENT,
  sshRemoteAccountLogin,
  type SshRemoteLoginStatusEvent,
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
import { PairPhoneModal, type RemoteLoginUiState } from "./MachinePairPhone";
import { MachinePhoneList } from "./MachinePhoneList";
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
      {machine.ssh ? (
        <MachineAnywhereAccessSection machine={machine} ssh={machine.ssh} view={view} connected={connected} />
      ) : (
        // A computer with TerminalX's window pairs phones there: Settings → Devices.
        machine.hasWindow === false && <MachinePhoneSection machine={machine} view={view} connected={connected} />
      )}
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

/**
 * Mobile & Anywhere Access card for SSH-backed VMs:
 * - 1-click "Enable Relay & Anywhere Access" (remote device-code login while staying loopback-only).
 * - 1-click "Pair Phone (QR)" modal (remote QR offer + incoming device fingerprint + Allow/Decline).
 */
function MachineAnywhereAccessSection({ machine, ssh, view, connected }: { machine: PairedMachine; ssh: SshMachineTransport; view: MachineVersionView; connected: boolean }) {
  const [loginState, setLoginState] = useState<RemoteLoginUiState>(() =>
    machine.relay ? { phase: "authenticated", account: null } : { phase: "idle" },
  );
  const [copiedCode, setCopiedCode] = useState(false);
  const [phoneModalOpen, setPhoneModalOpen] = useState(false);
  const copyTimer = useRef<number | null>(null);
  const { target, sshPort, identityFile, configPath, remotePort } = ssh;
  // Over the paired connection where the server can: then it knows which computer let the phone in.
  const { road: paired, connection } = usePairedPhoneRoad(machine, view, connected);
  const overSsh = useMemo(
    () => sshPhoneRoad(machine.machineId, { target, sshPort, identityFile, configPath, remotePort }),
    [machine.machineId, target, sshPort, identityFile, configPath, remotePort],
  );
  const phoneRoad = paired ?? overSsh;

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

        <PairPhoneRow name={machine.name} onPair={() => setPhoneModalOpen(true)} />
        {paired && <MachinePhoneList name={machine.name} connection={connection} readAgain={phoneModalOpen} />}
      </div>

      {phoneModalOpen && (
        <PairPhoneModal
          name={machine.name}
          road={phoneRoad}
          relay={{ loginState, copiedCode, onEnable: startRemoteLogin, onCopyUserCode: copyUserCode }}
          onClose={() => setPhoneModalOpen(false)}
        />
      )}
    </section>
  );
}

function PairPhoneRow({ name, onPair, instead }: { name: string; onPair: () => void; instead?: string | null }) {
  return (
    <div className="flex flex-wrap items-center gap-3 px-3.5 py-3">
      <span className="grid size-8 shrink-0 place-items-center rounded-md bg-well">
        <Smartphone className="size-4 text-muted-foreground" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-xs font-medium text-foreground">Pair a phone</div>
        <p className="mt-0.5 text-xs text-muted-foreground" data-testid="machine-pair-phone-text">
          {instead ?? `Scan a QR code from TerminalX on iOS to monitor and steer coding sessions on ${name} from anywhere.`}
        </p>
      </div>
      {!instead && (
        <Button size="sm" variant="outline" onClick={onPair} data-testid="ssh-pair-phone-button" className="shrink-0">
          <QrCode /> Pair Phone (QR)
        </Button>
      )}
    </div>
  );
}

/** The paired connection as the road for a phone (`machine/11`), or why it is none. */
function usePairedPhoneRoad(machine: PairedMachine, view: MachineVersionView, connected: boolean): { road: PhonePairRoad | null; instead: string | null; connection: CloudWorkspaceConnection | null } {
  const connection: CloudWorkspaceConnection | null = machineConnection(useMachineConnections(), machine.machineId).connection;
  const road = useMemo(() => (connection ? pairedPhoneRoad(connection) : null), [connection]);
  const live = view.client?.connection;
  if (!connected || !road || live?.state !== "connected") return { connection, road: null, instead: `Shown once ${machine.name} is connected.` };
  if (!view.granted?.includes("machine/11")) {
    return { connection, road: null, instead: `${machine.name} runs ${view.version ? `TerminalX ${view.version}` : "an older TerminalX"}, which cannot pair a phone from here. Update it first.` };
  }
  if (live.authority !== "manage") return { connection, road: null, instead: `Only a computer that manages ${machine.name} can pair a phone with it.` };
  return { connection, road, instead: null };
}

/**
 * Pairing a phone with a server this computer paired by code: no SSH, so the
 * server makes the code over the connection it already has (`machine/11`).
 * The person answers Allow here, as at the server's own terminal.
 */
function MachinePhoneSection({ machine, view, connected }: { machine: PairedMachine; view: MachineVersionView; connected: boolean }) {
  const [open, setOpen] = useState(false);
  const { road, instead, connection } = usePairedPhoneRoad(machine, view, connected);
  return (
    <section className="grid gap-2.5" data-testid="machine-phone-access" aria-label="Mobile Access">
      <h3 className={pageHeading}>Mobile Access</h3>
      <div className={cn(pageCard, "divide-y divide-hairline")}>
        <PairPhoneRow name={machine.name} onPair={() => setOpen(true)} instead={instead} />
        {road && <MachinePhoneList name={machine.name} connection={connection} readAgain={open} />}
      </div>
      {open && road && <PairPhoneModal name={machine.name} road={road} relay={null} onClose={() => setOpen(false)} />}
    </section>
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
