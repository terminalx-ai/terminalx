import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { listen } from "@tauri-apps/api/event";
import { Clipboard, Cloud, EllipsisVertical, Monitor, Play } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { OnyxSelect } from "@/components/ui/select";
import { api, errorMessage, type CloudWorkspaceListItem, type LocalVmStatus } from "@/lib/api";
import { onAppResume } from "@/lib/appResume";
import { cn } from "@/lib/cn";
import { VncView, type VncActions, type VncFitMode, type VncQuality, type VncState } from "./VncView";
import { ComputerSelection } from "./ComputerSelection";
import { CloudDesktopPane } from "@/components/cloud/CloudDesktopPane";
import type { ComputerContext, ComputerTarget } from "@/types/computer";
import { computerKey } from "@/types/computer";
import { cloudWorkspaceKey } from "@/types/target";
import { localVmRequest } from "@/lib/localVm";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { isMac } from "@/lib/platform";
import { useAccount } from "@/lib/account";
import { organizationName } from "@/lib/organizationName";
import { resumeCloudWorkspace, useCloudCatalog } from "@/lib/cloudCatalog";
import { reconnectCloudWorkspace, retainCloudConnection, subscribeCloudConnections, type CloudLease } from "@/lib/cloudConnections";
import { useCloudDesktopAgent } from "@/lib/cloudBrowser";
import { canTypeInTerminals } from "@/lib/cloudCollab";
import { archiving, deletion, isArchived, machineRunning, machineStarting, stopping } from "@/lib/cloudLifecycle";
import { openCloudVms } from "@/lib/sessions";
import { openCloudSetup } from "@/lib/cloudSetupFlow";
import { WithTooltip } from "@/components/ui/tooltip";

type Place = "local" | "cloud";
type Busy = "start" | "stop" | "reset" | "runtime" | null;

const BUSY_TEXT: Record<Exclude<Busy, null>, string> = {
  start: "Starting the local VM… The first start downloads the desktop (about 450 MB).",
  stop: "Stopping the local VM…",
  reset: "Removing the local VM…",
  runtime: "Starting the container runtime…",
};

/**
 * The right panel's Computer tab: a desktop the reader can watch, and take
 * control of, while agents use it to see and test what they build. Supports
 * both the Local VM (`container_vm.rs`) and live Cloud VM desktops.
 */
export function ComputerPanel({ active, context }: { active: boolean; context?: ComputerContext }) {
  const [place, setPlace] = useState<Place>("local");
  // A tab chooses its computer only behind Settings → Experimental → Local VM tasks; off, the Local VM as before.
  const choosing = useExperimentalSettings()?.localVmTasks === true;
  return (
    <div className="flex h-full flex-col" data-testid="panel-computer">
      <div
        role="radiogroup"
        aria-label="Computer"
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          event.preventDefault();
          const next: Place = place === "local" ? "cloud" : "local";
          setPlace(next);
          event.currentTarget.querySelector<HTMLButtonElement>(`[data-computer-place="${next}"]`)?.focus();
        }}
        className="flex h-[37px] shrink-0 items-stretch gap-1 px-2 text-body"
      >
        {(["local", "cloud"] as const).map((id) => (
          <button
            key={id}
            type="button"
            role="radio"
            data-computer-place={id}
            aria-checked={place === id}
            tabIndex={place === id ? 0 : -1}
            onClick={() => setPlace(id)}
            // The same height and underline as the chat's tab row, so the two lines meet.
            className={cn(
              "relative flex items-center rounded-sm px-2 outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50",
              place === id ? "text-foreground after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:rounded-t-full after:bg-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {id === "local" ? "Local VM" : "Cloud VM"}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1">{place === "local" ? context && choosing ? <ComputerSelection key={JSON.stringify(context)} context={context} active={active}>{(target) => <LocalVm key={target ? computerKey(target) : "manage"} active={active} target={target ?? undefined} />}</ComputerSelection> : <LocalVm active={active} /> : <CloudVm active={active} />}</div>
    </div>
  );
}

/**
 * The VM's screen, at its own 1280×900 shape: the live desktop while it runs,
 * and in its place, while it does not, what it needs and the button for it.
 */
function Screen({ children, live = false }: { children: ReactNode; live?: boolean }) {
  return (
    <div className="flex h-full items-start justify-center overflow-auto p-3">
      <div
        className={cn(
          "relative aspect-[1280/900] w-full overflow-hidden rounded-lg ring-1 ring-hairline-strong",
          live ? "bg-background" : "bg-[radial-gradient(120%_90%_at_30%_10%,var(--surface-raised),var(--surface-page))]",
        )}
      >
        {children}
      </div>
    </div>
  );
}

/** Words on the idle screen, centred, with the action under them. */
function Message({ title, children, actions }: { title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center text-body">
      <Monitor className="mb-1 size-5 text-faint" aria-hidden />
      <p className="text-body font-medium text-foreground">{title}</p>
      <div className="max-w-[34ch] leading-relaxed text-muted-foreground">{children}</div>
      {actions && <div className="mt-2 flex flex-wrap justify-center gap-2">{actions}</div>}
    </div>
  );
}

const LOCAL_QUALITIES: readonly VncQuality[] = ["sharp", "balanced", "low"];
const LOCAL_RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;
const LOCAL_STATUS_FRESH_MS = 15_000;

function LocalVm({ active, target }: { active: boolean; target?: ComputerTarget }) {
  const [status, setStatus] = useState<LocalVmStatus | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [control, setControl] = useState(false);
  const [view, setView] = useState<VncState>("connecting");
  const [attempt, setAttempt] = useState(0);
  const [autoRetry, setAutoRetry] = useState(0);
  const [fitMode, setFitMode] = useState<VncFitMode>("fit");
  const [quality, setQuality] = useState<VncQuality>("sharp");
  const [confirmReset, setConfirmReset] = useState(false);
  const vncActions = useRef<VncActions | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const lastCheckedAtRef = useRef(0);
  const staleRef = useRef(true);
  const activeRef = useRef(active);
  activeRef.current = active;
  const statusRef = useRef<LocalVmStatus | null>(null);
  statusRef.current = status;
  const viewRef = useRef<VncState>("connecting");
  viewRef.current = view;

  const handleVncState = useCallback((next: VncState) => {
    if (next === "connected") setAutoRetry(0);
    setView(next);
  }, []);

  useEffect(() => {
    if (!active || status?.state !== "running" || !status.viewer || view !== "disconnected") return;
    if (autoRetry >= LOCAL_RECONNECT_DELAYS_MS.length) return;
    const timer = window.setTimeout(() => {
      setAutoRetry((n) => n + 1);
      setAttempt((n) => n + 1);
    }, LOCAL_RECONNECT_DELAYS_MS[autoRetry]);
    return () => window.clearTimeout(timer);
  }, [active, status?.state, status?.viewer, view, autoRetry]);

  const pasteToLocalVm = async () => {
    if (!control || view !== "connected" || !vncActions.current) return;
    if (typeof navigator === "undefined" || typeof navigator.clipboard?.readText !== "function") return;
    try {
      const text = await navigator.clipboard.readText();
      if (text) {
        vncActions.current.pasteText(text);
        vncActions.current.focus();
      }
    } catch {
      // Clipboard read may be blocked by the host environment.
    }
  };

  const refresh = useCallback(async (force = true) => {
    if (inFlightRef.current) return inFlightRef.current;
    if (!force && statusRef.current && !staleRef.current) {
      if (statusRef.current.state === "running" && statusRef.current.viewer && viewRef.current === "connected") return;
      if (Date.now() - lastCheckedAtRef.current < LOCAL_STATUS_FRESH_MS) return;
    }
    const run = (async () => {
      try {
        const next = await (target ? localVmRequest("computer.viewer", { target }) : api.localVm.status());
        lastCheckedAtRef.current = Date.now();
        staleRef.current = false;
        setStatus(next);
        if (target) setError(null);
      } catch (e) {
        staleRef.current = true;
        if (target) setStatus(null);
        setError(errorMessage(e));
      } finally {
        inFlightRef.current = null;
      }
    })();
    inFlightRef.current = run;
    return run;
  }, [target]);
  // Read when the tab is shown if no fresh status is cached or an external change arrived while hidden.
  useEffect(() => {
    if (active) void refresh(false);
  }, [active, refresh]);
  // An agent started or stopped it (`terminalx vm …`).
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let gone = false;
    void listen("local_vm_changed", () => {
      staleRef.current = true;
      if (activeRef.current) void refresh(true);
    })
      .then((stop) => (gone ? stop() : (unlisten = stop)))
      .catch(() => {});
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [refresh]);
  // Re-check when returning to the app in case Docker/Colima was started or stopped externally.
  useEffect(() => {
    return onAppResume(() => {
      staleRef.current = true;
      if (activeRef.current) void refresh(true);
    });
  }, [refresh]);

  const act = async (kind: Exclude<Busy, null>, call: () => Promise<LocalVmStatus>) => {
    setBusy(kind);
    setError(null);
    try {
      const next = await call();
      lastCheckedAtRef.current = Date.now();
      staleRef.current = false;
      setStatus(next);
      setControl(false);
    } catch (e) {
      staleRef.current = true;
      setError(errorMessage(e));
      void refresh(true);
    } finally {
      setBusy(null);
    }
  };
  const check = <Button size="sm" variant="ghost" onClick={() => void refresh(true)}>Check again</Button>;
  const failure = error && (
    <p role="alert" className="px-4 text-center text-body text-destructive">
      {error}
    </p>
  );
  const idle = (screen: ReactNode) => (
    <div className="flex h-full flex-col">
      <div className="min-h-0">
        <Screen>{screen}</Screen>
      </div>
      {failure}
    </div>
  );

  if (busy) {
    return idle(
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center text-support text-muted-foreground" role="status">
        <ProcessingMark tone="current" decorative className="size-4" />
        <span className="max-w-[34ch] leading-relaxed">{BUSY_TEXT[busy]}</span>
      </div>,
    );
  }
  if (!status) {
    if (!error) return null;
    return (
      <div className="flex h-full flex-col">
        <div className="min-h-0">
          <Screen>
            <Message title="Couldn’t check the local VM" actions={<Button size="sm" variant="outline" onClick={() => void refresh()}>Try again</Button>}>
              <span role="alert" className="text-destructive">{error}</span>
            </Message>
          </Screen>
        </div>
      </div>
    );
  }

  if (status.state === "no_runtime") {
    return idle(
      <Message title="Needs Docker or Podman" actions={check}>
        The local VM is a Linux desktop in a container. {isMac ? <>Install Docker Desktop, or Colima with <code className="font-mono">brew install colima docker</code>.</> : "Install Docker Desktop or Podman."}
      </Message>,
    );
  }
  if (status.state === "runtime_down") {
    const runtime = status.runtime === "podman" ? "Podman" : "Docker";
    return idle(
      <Message
        title={`${runtime} isn't running`}
        actions={
          <>
            {status.runtime !== "podman" && (
              <Button size="sm" onClick={() => void act("runtime", api.localVm.startRuntime)}>
                {status.colima ? "Start Colima" : "Open Docker Desktop"}
              </Button>
            )}
            {check}
          </>
        }
      >
        The local VM runs on {runtime}. Start it to use the VM.
      </Message>,
    );
  }
  if (status.state !== "running" || !status.viewer) {
    return idle(
      <Message title="A Linux desktop for you and your agents" actions={<Button size="sm" onClick={() => void act("start", api.localVm.start)}>Start local VM</Button>}>
        Watch it here and take control when you need to. Select its desktop attachment separately for an agent tab.
      </Message>,
    );
  }

  const { port, password } = status.viewer;
  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1">
        <Screen live>
          <VncView
            port={port}
            password={password}
            control={active && control}
            attempt={attempt}
            fitMode={fitMode}
            quality={quality}
            onState={handleVncState}
            actionsRef={vncActions}
          />
          {control && <div className="pointer-events-none absolute inset-0 rounded-lg ring-2 ring-inset ring-ring/70" aria-hidden />}
          {view !== "connected" && (
            <div role={view === "connecting" ? "status" : undefined} className="absolute inset-0 flex items-center justify-center gap-2 text-support text-muted-foreground">
              {view === "connecting" ? (
                <>
                  <ProcessingMark tone="current" decorative className="size-3.5" /> Connecting…
                </>
              ) : (
                <Button size="sm" variant="outline" onClick={() => { setAutoRetry(0); setAttempt((n) => n + 1); }}>
                  Reconnect
                </Button>
              )}
            </div>
          )}
        </Screen>
      </div>
      {failure}
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 px-3 py-1.5 text-body">
        <span className="size-1.5 shrink-0 rounded-full bg-add" aria-hidden />
        <span className="min-w-0 flex-1 truncate text-muted-foreground" title="Dev servers on this machine are at host.docker.internal:<port> inside the VM.">
          {control ? "You have control" : "Linux desktop · host.docker.internal"}
        </span>
        <Button size="xs" variant="ghost" title="Toggle Fit / 1:1 scaling" onClick={() => setFitMode((m) => (m === "fit" ? "1:1" : "fit"))}>
          {fitMode === "fit" ? "Fit" : "1:1"}
        </Button>
        <Button
          size="xs"
          variant="ghost"
          title="Cycle Sharp / Balanced / Low quality"
          onClick={() => setQuality((q) => LOCAL_QUALITIES[(LOCAL_QUALITIES.indexOf(q) + 1) % LOCAL_QUALITIES.length])}
        >
          {quality === "sharp" ? "Sharp" : quality === "low" ? "Low" : "Balanced"}
        </Button>
        {control && (
          <Button size="xs" variant="ghost" disabled={view !== "connected"} aria-label="Paste clipboard into local VM" title="Paste clipboard into local VM" onClick={() => void pasteToLocalVm()}>
            <Clipboard className="size-3" aria-hidden />
          </Button>
        )}
        <Button size="sm" variant={control ? "default" : "outline"} disabled={view !== "connected"} onClick={() => setControl((on) => !on)}>
          {control ? "Release" : "Take control"}
        </Button>
        {!target && <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-xs" aria-label="Local VM actions">
              <EllipsisVertical />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => void act("stop", api.localVm.stop)}>Stop</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setConfirmReset(true)}>Reset (start fresh)</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>}
      </div>
      <ConfirmDialog
        open={confirmReset}
        title="Reset the local VM?"
        action="Reset local VM"
        destructive
        busy={busy === "reset"}
        onAction={() => {
          setConfirmReset(false);
          void act("reset", api.localVm.reset);
        }}
        onCancel={() => setConfirmReset(false)}
      >
        This removes the local VM container and any files or apps installed inside it, then starts fresh next time.
      </ConfirmDialog>
    </div>
  );
}

function vmKeyOf(item: CloudWorkspaceListItem): string {
  return `${item.workspace.orgId}:${item.workspace.id}`;
}

function vmStateLabel(item: CloudWorkspaceListItem): string {
  if (deletion(item) === "running") return "Deleting…";
  if (archiving(item)) return "Archiving…";
  if (stopping(item)) return "Stopping…";
  if (machineRunning(item)) return "Running";
  if (machineStarting(item)) return "Starting";
  if (item.workspace.state === "suspended") return "Stopped";
  if (item.workspace.state === "attention-required") return "Needs attention";
  return item.workspace.state;
}

function CloudVm({ active }: { active: boolean }) {
  const catalog = useCloudCatalog();
  const { status: account } = useAccount();
  const signedIn = account.state === "signed-in";

  const orgNames = useMemo(() => {
    const map = new Map<string, string>();
    if (account.state === "signed-in") {
      for (const org of account.organizations ?? []) map.set(org.id, organizationName(org));
    }
    return map;
  }, [account]);

  const vms = useMemo(() => {
    if (!signedIn) return [] as CloudWorkspaceListItem[];
    const items: CloudWorkspaceListItem[] = [];
    for (const org of Object.values(catalog.orgs)) {
      for (const item of org.workspaces) {
        if (isArchived(item.workspace) || item.workspace.state === "destroyed") continue;
        items.push(item);
      }
    }
    const rank = (item: CloudWorkspaceListItem) => {
      if (machineRunning(item)) return 0;
      if (machineStarting(item)) return 1;
      if (item.workspace.state === "suspended") return 2;
      return 3;
    };
    return items.sort(
      (a, b) =>
        rank(a) - rank(b) ||
        (b.workspace.lastActivityAt ?? b.workspace.updatedAt ?? 0) -
          (a.workspace.lastActivityAt ?? a.workspace.updatedAt ?? 0) ||
        a.workspace.name.localeCompare(b.workspace.name),
    );
  }, [signedIn, catalog.orgs]);

  const [pickedId, setPickedId] = useState<string | null>(null);
  const selected = useMemo(() => {
    if (vms.length === 0) return null;
    if (pickedId) {
      const match = vms.find((item) => vmKeyOf(item) === pickedId);
      if (match) return match;
    }
    return vms.find((item) => machineRunning(item)) ?? vms[0] ?? null;
  }, [vms, pickedId]);

  const selectedOrgId = selected?.workspace.orgId ?? null;
  const selectedWorkspaceId = selected?.workspace.id ?? null;
  const isDeleting = selected ? deletion(selected) === "running" : false;
  const isRunning = selected ? !isDeleting && machineRunning(selected) : false;
  const isStarting = selected ? !isDeleting && machineStarting(selected) : false;
  const isSuspended = !isDeleting && !isStarting && selected?.workspace.state === "suspended";

  const [lease, setLease] = useState<CloudLease | null>(null);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [connectAttempt, setConnectAttempt] = useState(0);
  const [, setConnTick] = useState(0);
  const [resumingVm, setResumingVm] = useState(false);
  const [resumeError, setResumeError] = useState<string | null>(null);

  useEffect(() => {
    setResumeError(null);
  }, [selectedOrgId, selectedWorkspaceId]);

  useEffect(() => {
    if (!active || !selectedOrgId || !selectedWorkspaceId || !isRunning) {
      setLease(null);
      setConnectError(null);
      return;
    }
    let cancelled = false;
    let held: CloudLease | null = null;
    let unwatchClient: (() => void) | null = null;
    setConnectError(null);
    void retainCloudConnection({ orgId: selectedOrgId, workspaceId: selectedWorkspaceId }, "connect")
      .then((nextLease) => {
        if (cancelled) {
          nextLease.release();
          return;
        }
        held = nextLease;
        setLease(nextLease);
        const client = nextLease.current()?.client ?? nextLease.client;
        if (client && typeof client.onState === "function") {
          unwatchClient = client.onState(() => setConnTick((t) => t + 1));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLease(null);
          setConnectError(errorMessage(err));
        }
      });
    const unsub = subscribeCloudConnections(() => setConnTick((t) => t + 1));
    return () => {
      cancelled = true;
      unsub();
      unwatchClient?.();
      held?.release();
      setLease(null);
    };
  }, [active, selectedOrgId, selectedWorkspaceId, isRunning, connectAttempt]);

  const activeClient = lease ? (lease.current()?.client ?? lease.client) : null;
  const workspaceKey = selectedOrgId && selectedWorkspaceId ? cloudWorkspaceKey(selectedOrgId, selectedWorkspaceId) : null;
  const desktopAgent = useCloudDesktopAgent(activeClient, workspaceKey);
  const liveYou = activeClient?.connection.state === "connected" ? (activeClient.connection.you ?? null) : null;
  const you = liveYou ?? (selected?.workspace.you ? { userId: "", ...selected.workspace.you } : null);
  const isManage = activeClient?.connection.state === "connected"
    ? activeClient.connection.authority === "manage"
    : selected?.workspace.authority === "manage";
  // Managers and collab drivers with approval rights control directly; when role info
  // is absent on a participate link, allow attempting control and rely on CloudDesktopPane's forbidden fallback.
  const mayControl = isManage ? true : you ? canTypeInTerminals(you) : true;

  if (!signedIn || vms.length === 0) {
    return (
      <Screen>
        <Message
          title={!signedIn ? "Sign in to use cloud VMs" : "No cloud VMs yet"}
          actions={
            <>
              <Button size="sm" onClick={() => openCloudSetup({ kind: "create" })}>
                Set up cloud VMs
              </Button>
              <Button size="sm" variant="outline" onClick={() => openCloudVms()}>
                Open cloud VMs
              </Button>
            </>
          }
        >
          {!signedIn
            ? "Sign in to view and interact with browsers and desktop apps running in your cloud VMs."
            : "Launch a cloud VM to view and interact with its desktop and browser right beside your chat."}
        </Message>
      </Screen>
    );
  }

  const multiOrg = orgNames.size > 1;
  const options = vms.map((item) => {
    const orgLabel = multiOrg ? orgNames.get(item.workspace.orgId) : null;
    return {
      value: vmKeyOf(item),
      label: orgLabel
        ? `${item.workspace.name} · ${orgLabel} · ${vmStateLabel(item)}`
        : `${item.workspace.name} · ${vmStateLabel(item)}`,
    };
  });

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="cloud-vm-panel">
      <div className="flex shrink-0 items-center gap-2 px-2.5 py-1.5 text-body">
        {isStarting && !isRunning ? (
          <ProcessingMark state="processing" tone="info" decorative className="size-3" />
        ) : (
          <span
            className={cn("size-1.5 shrink-0 rounded-full", isRunning ? "bg-add" : isSuspended ? "bg-faint" : "bg-warning")}
            aria-hidden
          />
        )}
        <OnyxSelect
          variant="compact"
          aria-label="Cloud VM"
          value={selected ? vmKeyOf(selected) : ""}
          onValueChange={(next) => setPickedId(next)}
          options={options}
          className="h-6 min-w-0 flex-1 rounded-md px-2 text-dense"
        />
        <WithTooltip label="Open cloud VMs">
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Open cloud VMs"
            onClick={() => openCloudVms()}
          >
            <Cloud className="size-3.5" aria-hidden />
          </Button>
        </WithTooltip>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        {selected && isRunning ? (
          connectError ? (
            <Screen>
              <Message
                title={`Couldn’t connect to ${selected.workspace.name}`}
                actions={
                  <Button size="sm" variant="outline" onClick={() => setConnectAttempt((n) => n + 1)}>
                    Try again
                  </Button>
                }
              >
                <span role="alert" className="text-destructive">{connectError}</span>
              </Message>
            </Screen>
          ) : (
            <CloudDesktopPane
              key={`${selected.workspace.orgId}:${selected.workspace.id}:${mayControl}`}
              client={activeClient}
              asleep={false}
              control={mayControl}
              visible={active}
              compact
              workspaceName={selected.workspace.name}
              agent={desktopAgent?.driving ?? null}
              onReconnect={() => {
                reconnectCloudWorkspace({ orgId: selected.workspace.orgId, workspaceId: selected.workspace.id });
                setConnectAttempt((n) => n + 1);
              }}
            />
          )
        ) : selected && isDeleting ? (
          <Screen>
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center text-support text-muted-foreground" role="status">
              <ProcessingMark tone="current" decorative className="size-4" />
              <p className="text-body font-medium text-foreground">Deleting {selected.workspace.name}…</p>
              <span className="max-w-[34ch] leading-relaxed">Removing this cloud VM and releasing its resources.</span>
            </div>
          </Screen>
        ) : selected && isSuspended ? (
          <Screen>
            <Message
              title={`${selected.workspace.name} is stopped`}
              actions={
                <Button
                  size="sm"
                  disabled={resumingVm}
                  onClick={() => {
                    setResumingVm(true);
                    setResumeError(null);
                    void resumeCloudWorkspace(selected)
                      .catch((err) => setResumeError(errorMessage(err)))
                      .finally(() => setResumingVm(false));
                  }}
                >
                  {resumingVm ? <ProcessingMark tone="current" decorative className="size-3.5" /> : <Play className="size-3.5" aria-hidden />}
                  <span>{resumingVm ? "Waking…" : "Wake VM"}</span>
                </Button>
              }
            >
              Wake this cloud VM to view and interact with its live desktop and browser.
              {resumeError && <p role="alert" className="mt-2 text-destructive">{resumeError}</p>}
            </Message>
          </Screen>
        ) : selected && isStarting ? (
          <Screen>
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center text-support text-muted-foreground" role="status">
              <ProcessingMark tone="current" decorative className="size-4" />
              <p className="text-body font-medium text-foreground">Starting {selected.workspace.name}…</p>
              <span className="max-w-[34ch] leading-relaxed">The live desktop will connect automatically once the VM is ready.</span>
            </div>
          </Screen>
        ) : (
          <Screen>
            <Message
              title={selected ? `${selected.workspace.name} needs attention` : "Cloud VM unavailable"}
              actions={
                <Button size="sm" variant="outline" onClick={() => openCloudVms()}>
                  Open cloud VMs
                </Button>
              }
            >
              Open cloud VMs to inspect or restart this VM before connecting to its desktop.
            </Message>
          </Screen>
        )}
      </div>
    </div>
  );
}
