import { cn } from "@/lib/cn";
import { WorkspaceFollowButton } from "./WorkspaceFollowing";
import { workspaceLabel, workspaceOwner } from "@/lib/cloudWorkspaceLinks";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Cloud, PanelLeft, Play, RotateCcw } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import type { WorkspaceConnectionState } from "@terminalx/portable/workspace";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { TITLEBAR_INSET } from "@/components/layout/AppShell";
import { unscaledTitlebarInset } from "@/lib/appZoom";
import { workspaceRowState } from "@/components/layout/cloud/rowState";
import { useOrganizationVisibility } from "@/lib/organizationVisibility";
import { NotSharedNotice } from "./CloudCollab";
import { DeletionProgress } from "./CloudWorkspaceLifecycle";
import { CloudWorkspaceDetails } from "./CloudWorkspaceDetails";
import { WorkspaceLifecycleDialog } from "./WorkspaceActions";
import { WorkspaceRestartDialog } from "./WorkspaceActionsRestart";
import { CloudDiagnosticsDialog, offersCloudDiagnostics } from "./CloudDiagnosticsDialog";
import { canRestartWorkspace, detailsScope, useWorkspaceDetailsAvailable, workspaceRestarting } from "@/lib/cloudWorkspaceDetails";
import { ExecutionLocation, WorkspaceView, describe, describeConnectionDetail, describeWorkspace, type OpenedWorkspace } from "./CloudWorkspaceView";
import { workspaceTargetKey, type CloudWorkspaceListItem } from "@/lib/api";
import { accessLostReason, clearCollabAccess } from "@/lib/cloudCollab";
import { closeCloudConnection, retainCloudConnection, setSelectedCloudConnection, subscribeCloudConnections, type CloudLease } from "@/lib/cloudConnections";
import { findCloudWorkspace, refreshCloudCatalog, resumeCloudWorkspace, useCloudCatalog } from "@/lib/cloudCatalog";
import { CloudWorkspaceAttention, takeAttentionSessionRequest, useAttentionSessionRequest } from "./CloudWorkspaceAttention";
import { CloudStartFailure } from "./CloudStartFailure";
import { resolveCloudAttention } from "@/lib/cloudAttention";
import { resolveCloudStartFailure, startRecoveryAvailable } from "@/lib/cloudStartFailure";
import { CloudResourceNotice } from "@/components/cloud/CloudResourceNotice";
import { archiving, deletion, lastSavedText, lifecycleErrorMessage, resuming as workspaceResuming } from "@/lib/cloudLifecycle";
import { useCloudAgentRan } from "@/lib/cloudSessions";
import { detachCloudTerminals, errorCode } from "@/lib/cloudTerminals";
import { selectCloudSession, selectSession } from "@/lib/sessions";
import { useAccount } from "@/lib/account";
import { computerColorCss, computerNameOf } from "@/lib/computerIdentity";
import { managesOrganization } from "@/lib/multiOrg";
import { cloudSessionKey, cloudWorkspaceKey, parseCloudWorkspaceKey } from "@/types/target";
import { AppMenu } from "@/components/layout/AppMenu";
import { NavigationButtons } from "@/components/layout/NavigationButtons";
import { WindowControls } from "@/components/layout/WindowControls";

const UNRESPONSIVE_DELAY_MS = 15_000;
const NOT_CONNECTED: WorkspaceConnectionState = { state: "idle" };
type HealthAction = "restart" | "diagnostics" | "start-diagnostics";

/** Connect to a running or stopped workspace without waking it, including a recovered launch whose server state still lags. */
function openable(item: CloudWorkspaceListItem): boolean {
  const recovered = item.workspace.state === "attention-required" && !resolveCloudAttention(item);
  return (["ready", "suspended", "archived"].includes(item.workspace.state) || recovered) && !deletion(item) && !archiving(item);
}

function inspectable(item: CloudWorkspaceListItem): boolean {
  return item.workspace.state === "attention-required" && !deletion(item) && !archiving(item);
}

/**
 * A cloud workspace in the main slot, with the sidebar kept (PRO-23 CS-5).
 * The connection is a lease from the connection manager, so the sidebar's
 * session list follows it live. Its agent sessions open in the same
 * SessionView as a local session (#1289), never in a chat of this view's own.
 *
 * The workspace view (terminals, agent sessions, files, git). Selecting only looks: it connects with `connect`,
 * never `wake`, so a stopped workspace shows its saved agent conversations
 * and stays stopped until Resume is pressed.
 */
export function CloudWorkspaceMain({ workspaceKey, sidebarOpen, onToggleSidebar }: { workspaceKey: string; sidebarOpen: boolean; onToggleSidebar: () => void }) {
  const catalog = useCloudCatalog();
  const sections = useOrganizationVisibility();
  const parsed = parseCloudWorkspaceKey(workspaceKey);
  const { status: accountStatus } = useAccount();
  const computer = accountStatus.organizations?.find((org) => org.id === parsed?.orgId) ?? null;
  // Signed out, or no longer a member: nothing of the organization is shown or connected.
  const member = !!parsed && sections.live.has(parsed.orgId);
  const item = parsed && member ? findCloudWorkspace(catalog, parsed.orgId, parsed.workspaceId) : null;
  const detailsAvailable = useWorkspaceDetailsAvailable(parsed?.orgId ?? "");
  const restarting = detailsAvailable && !!item && workspaceRestarting(item);
  const org = parsed ? catalog.orgs[parsed.orgId] : undefined;
  // #497: the API refused `open` for access (a revoked share, a workspace made
  // private). The refusal is kept with its workspace. A list asked for after
  // it that names a role for this person opens it again, once: if that open is
  // refused too (a list that lags the runtime), only Check again retries, so a
  // refused open never loops with the list it asks for. A row without a role
  // (an older server) never opens it on its own.
  const [refused, setRefused] = useState<{ key: string; at: number; autoSpent: boolean } | null>(null);
  // The workspace whose last unlock was automatic or asked for, until a connect succeeds.
  const unlocked = useRef<string | null>(null);
  const refusal = refused?.key === workspaceKey ? refused : null;
  const listRequestedAt = org?.requestedAt ?? null;
  const listedRole = item?.workspace.you?.role;
  const sharedAgain = !!refusal && !refusal.autoSpent && !!listedRole && listedRole !== "none" && listRequestedAt !== null && listRequestedAt > refusal.at;
  const locked = !!refusal && !sharedAgain;
  const [inspection, setInspection] = useState<string | null>(null);
  const sessionRequest = useAttentionSessionRequest();
  const requestedInspection = sessionRequest?.key === workspaceKey;
  const inspecting = inspection === workspaceKey || requestedInspection;
  const canOpen = !!item && !locked && (openable(item) || restarting || (inspecting && inspectable(item)));
  // The lease, and through it the workspace's connection of now: the manager
  // replaces it when the workspace stops and comes back, and the view follows.
  const [held, setHeld] = useState<{ lease: CloudLease; name: string; provider: OpenedWorkspace["provider"]; workspaceState: OpenedWorkspace["workspaceState"] } | null>(null);
  const current = useSyncExternalStore(subscribeCloudConnections, () => held?.lease.current() ?? null, () => null);
  // While the manager replaces the lease's connection (its workspace came
  // back, or a dead one is attached again) the view keeps the one it showed:
  // its state reads not connected meanwhile, and nothing it shows is
  // unmounted and read again for a reconnect (#1288). A lease that ended
  // shows nothing.
  const shown = useRef<{ lease: CloudLease; connection: NonNullable<typeof current> } | null>(null);
  if (!held) shown.current = null;
  else if (current) shown.current = { lease: held.lease, connection: current };
  const connection = current ?? (held && shown.current?.lease === held.lease && !held.lease.ended() ? shown.current.connection : null);
  const state = useSyncExternalStore<WorkspaceConnectionState>(subscribeCloudConnections, () => held?.lease.state() ?? NOT_CONNECTED, () => NOT_CONNECTED);
  const [error, setError] = useState<string | null>(null);
  // Asking for the connection again after it could not be opened.
  const [attempt, setAttempt] = useState(0);
  const [resuming, setResuming] = useState(false);
  // The list's state of now, so the view's chips follow a stop or a resume instead of what was true when it was opened.
  const listState = item?.workspace.state ?? null;
  const opened = useMemo<OpenedWorkspace | null>(
    () => (held && connection ? { connection, name: held.name, provider: held.provider, workspaceState: listState ?? held.workspaceState } : null),
    [held, connection, listState],
  );
  // A retried delete the server refuses because work is still running: the delete dialog says what would be lost and asks.
  const [forcing, setForcing] = useState(false);

  useEffect(() => {
    if (!parsed || !item || !canOpen) return;
    let live = true;
    let lease: CloudLease | null = null;
    const key = cloudWorkspaceKey(parsed.orgId, parsed.workspaceId);
    setSelectedCloudConnection(key);
    setError(null);
    retainCloudConnection({ orgId: parsed.orgId, workspaceId: parsed.workspaceId }, "connect")
      .then((next) => {
        if (!live) return next.release();
        lease = next;
        setHeld({ lease: next, name: item.workspace.name, provider: item.workspace.provider, workspaceState: item.workspace.state });
      })
      .catch((e: unknown) => live && setError(lifecycleErrorMessage(errorCode(e))));
    return () => {
      live = false;
      setHeld(null);
      setSelectedCloudConnection(null);
      lease?.release();
    };
    // The workspace's identity decides the connection; row refreshes do not. A
    // stopped workspace that runs again is followed by the connection manager
    // on the same lease, so a resume never remounts the view (#1288).
  }, [workspaceKey, canOpen, attempt]); // eslint-disable-line react-hooks/exhaustive-deps

  const refusedNow = state.state === "reconnecting" && accessLostReason(state.reason);
  useEffect(() => {
    if (!refusedNow) return;
    setRefused((current) => (current?.key === workspaceKey ? current : { key: workspaceKey, at: Date.now(), autoSpent: unlocked.current === workspaceKey }));
  }, [refusedNow, workspaceKey]);
  useEffect(() => {
    if (state.state === "connected") unlocked.current = null;
  }, [state.state]);
  useEffect(() => {
    if (!sharedAgain) return;
    unlocked.current = workspaceKey;
    setRefused(null);
  }, [sharedAgain, workspaceKey]);
  // Check again: one more open, whatever the list says; refused again, it locks again.
  const recheck = () => {
    if (!parsed) return;
    unlocked.current = workspaceKey;
    setRefused(null);
    void refreshCloudCatalog(parsed.orgId);
  };
  // Refused: close the connection, which would only retry `open` for ever, and read the list so the sidebar row follows.
  useEffect(() => {
    if (!locked || !parsed) return;
    const key = cloudWorkspaceKey(parsed.orgId, parsed.workspaceId);
    clearCollabAccess(key);
    detachCloudTerminals(key);
    closeCloudConnection({ orgId: parsed.orgId, workspaceId: parsed.workspaceId });
    void refreshCloudCatalog(parsed.orgId);
  }, [locked, workspaceKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const resume = async () => {
    if (!item) return;
    setResuming(true);
    setError(null);
    try {
      // The explicit action: one resume (which already updates the catalog snapshot), then polling follows it to running.
      await resumeCloudWorkspace(item);
    } catch (e) {
      setError(lifecycleErrorMessage(errorCode(e)));
    } finally {
      setResuming(false);
    }
  };

  const agentRan = useCloudAgentRan(item);
  const attention = item ? resolveCloudAttention(item, { agentRan, connection: state.state }) : null;
  const startRecovery = !!item && !locked && !refusedNow && !restarting && item.workspace.you?.role !== "none"
    && !(state.state === "connected" && state.you?.role === "none")
    && startRecoveryAvailable(accountStatus, item.workspace.orgId);
  const startFailure = startRecovery && item ? resolveCloudStartFailure(item, { agentRan, connection: state.state }) : null;
  const startResuming = startRecovery && !!item && workspaceResuming(item) && item.latestOperation?.transportAction !== "restart";
  const legacyAttention = startFailure || startResuming ? null : attention;
  const rowState = item ? workspaceRowState(item, agentRan) : null;
  const [agentRequest, setAgentRequest] = useState({ key: workspaceKey, revision: 0 });
  const inspect = useCallback(() => {
    setInspection(workspaceKey);
    setAgentRequest((value) => ({ key: workspaceKey, revision: value.key === workspaceKey ? value.revision + 1 : 1 }));
  }, [workspaceKey]);
  useEffect(() => {
    if (!requestedInspection || !sessionRequest) return;
    inspect();
    takeAttentionSessionRequest(sessionRequest);
  }, [sessionRequest, requestedInspection, inspect]);
  const deleting = item ? deletion(item) : null;
  const isArchiving = item ? archiving(item) : false;
  const stopped = !restarting && !deleting && !isArchiving && item?.workspace.state === "suspended";
  const saved = item ? lastSavedText(item) : null;
  const [healthAction, setHealthAction] = useState<{ key: string; scope: string; action: HealthAction } | null>(null);
  const healthScope = detailsScope();
  useEffect(() => { setHealthAction(null); }, [workspaceKey, healthScope]);
  const startDiagnostics = startRecovery && !!item && managesOrganization(accountStatus, item.workspace.orgId) === true;
  const activeHealthAction = (healthAction?.action === "start-diagnostics" ? startDiagnostics : detailsAvailable)
    && !locked && healthAction?.key === workspaceKey && healthAction.scope === healthScope
    ? healthAction.action : null;
  const recovering = detailsAvailable && !locked && !refusedNow && !restarting && item?.workspace.state === "ready"
    && (state.state === "waitingForRuntime" || state.state === "reconnecting");
  const [unresponsiveKey, setUnresponsiveKey] = useState<string | null>(null);
  const recoveryKey = recovering ? JSON.stringify([healthScope, workspaceKey]) : null;
  useEffect(() => {
    setUnresponsiveKey(null);
    if (!recoveryKey) return;
    const timer = setTimeout(() => setUnresponsiveKey(recoveryKey), UNRESPONSIVE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [recoveryKey]);
  const unresponsive = !!item && recoveryKey !== null && unresponsiveKey === recoveryKey;
  const diagnosticsOffered = !!item && offersCloudDiagnostics(accountStatus, item.workspace.orgId);
  const health = (action: HealthAction) => setHealthAction({ key: workspaceKey, scope: healthScope, action });

  const statusTooltip = useMemo(() => {
    const workspaceText = item ? describeWorkspace(item, undefined, agentRan) : null;
    const connectionDetail = !restarting && !startFailure && opened ? describeConnectionDetail(state) : null;
    const parts = [workspaceText, connectionDetail].filter(Boolean);
    return parts.length ? parts.join(" — ") : undefined;
  }, [item, agentRan, restarting, startFailure, opened, state]);

  return (
    <main className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-clip" data-testid="cloud-workspace-main">
      <header
        data-tauri-drag-region="deep"
        className="@container/cloud-header flex h-(--titlebar-h) shrink-0 items-center gap-1.5 bg-transparent px-2"
        style={{ paddingLeft: sidebarOpen ? 8 : unscaledTitlebarInset(TITLEBAR_INSET) }}
      >
        {!sidebarOpen && (
          <>
            <AppMenu />
            <WithTooltip label="Show sidebar" shortcut="app.toggleSidebar">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Show sidebar"
                onFocus={(event) => {
                  if (event.currentTarget.dataset.suppressFocusTooltip) {
                    delete event.currentTarget.dataset.suppressFocusTooltip;
                    event.preventDefault();
                  }
                }}
                onClick={(event) => {
                  if (event.detail > 0) event.currentTarget.blur();
                  onToggleSidebar();
                }}
              >
                <PanelLeft />
              </Button>
            </WithTooltip>
            <NavigationButtons />
          </>
        )}
        {/* The organization's cloud computer, in its name and colour (PRO-370). */}
        <Cloud className="size-4 shrink-0" style={{ color: computer ? computerColorCss(computer.computerColor) : undefined }} />
        {computer && (
          <>
            <span className="max-w-40 shrink-0 truncate font-mono text-code text-muted-foreground @max-[560px]/cloud-header:hidden" data-testid="cloud-computer-name">{computerNameOf(computer)}</span>
            <span className="shrink-0 text-support text-faint @max-[560px]/cloud-header:hidden" aria-hidden>›</span>
          </>
        )}
        <span className="min-w-0 truncate text-body font-medium">{item ? workspaceLabel(item.workspace) : "Cloud VM"}</span>
        {item && workspaceOwner(item.workspace) && (
          <span className="truncate text-support text-faint @max-[620px]/cloud-header:hidden" data-testid="cloud-workspace-owner">
            {workspaceOwner(item.workspace)}
          </span>
        )}
        {item && !locked && <CloudWorkspaceDetails item={item} />}
        {item && !locked && <WorkspaceFollowButton key={`${item.workspace.orgId}:${item.workspace.id}`} item={item} />}
        {item && <ExecutionLocation provider={item.workspace.provider} name={item.workspace.name} className="@max-[680px]/cloud-header:hidden" />}
        <span className="ml-auto min-w-0 truncate text-support text-muted-foreground" data-testid="cloud-connection-state" title={statusTooltip}>
          {!restarting && (startFailure?.label ?? (startResuming ? "Waking" : rowState?.label))}
          {!restarting && !startFailure && opened && state.state !== "idle" && state.state !== "suspended" ? ` · ${describe(state)}` : ""}
        </span>
        {stopped && !startFailure && !startResuming && (
          <Button size="sm" variant="outline" className="shrink-0" disabled={resuming} onClick={() => void resume()}>
            {resuming ? <ProcessingMark size="icon" tone="current" decorative /> : <Play />} Wake
          </Button>
        )}
        <WindowControls />
      </header>
      {item && startRecovery && <CloudStartFailure key={JSON.stringify([healthScope, workspaceKey])} item={item} failure={startFailure} resuming={startResuming}
        canInspect={(row) => openable(row) || inspectable(row)} onInspect={inspect}
        onDiagnostics={startDiagnostics ? () => health("start-diagnostics") : undefined} />}
      {item && legacyAttention && canOpen && !locked && !restarting && <CloudWorkspaceAttention item={item} input={{ agentRan, connection: state.state }} onOpenSession={inspect} />}
      {unresponsive && <section aria-label="VM health" className="shrink-0 px-4 py-3 text-body">
        <p className="font-medium">Cloud VM unresponsive</p>
        <p className="mt-1 text-muted-foreground">TerminalX is trying to reconnect to the runtime.</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {canRestartWorkspace(item) && <Button size="xs" variant="outline" onClick={() => health("restart")}><RotateCcw /> Restart</Button>}
          {diagnosticsOffered && <Button size="xs" variant="outline" onClick={() => health("diagnostics")}>Open diagnostics</Button>}
        </div>
      </section>}
      {item && activeHealthAction === "restart" && <WorkspaceRestartDialog item={item} onClose={() => setHealthAction(null)} />}
      {item && diagnosticsOffered && (activeHealthAction === "diagnostics" || activeHealthAction === "start-diagnostics") &&
        <CloudDiagnosticsDialog request={{ orgId: item.workspace.orgId, workspaceId: item.workspace.id }} onClose={() => setHealthAction(null)} />}
      {stopped && !startResuming && (
        <div className="shrink-0 px-4 py-1.5 text-support text-muted-foreground" role="status" data-testid="cloud-stopped-banner">
          Stopped. Saved agent conversations are shown; nothing runs until you wake it.
          {saved && <span data-testid="cloud-last-saved"> {saved}</span>}
        </div>
      )}
      {member && item && parsed && <CloudResourceNotice workspaceKey={cloudWorkspaceKey(parsed.orgId, parsed.workspaceId)} manage={state.state === "connected" && state.authority === "manage"} />}
      {error && <p role="alert" className="shrink-0 border-b border-destructive/20 px-4 py-1.5 text-body text-destructive">Could not open this VM. {error} <Button size="xs" variant="outline" onClick={() => setAttempt((n) => n + 1)}>Try again</Button></p>}
      {!member ? (
        <Centered>
          <span className="flex flex-col items-center gap-2">
            You no longer have access to this cloud VM from here.
            <Button size="sm" variant="outline" onClick={() => selectSession(null)}>
              Back
            </Button>
          </span>
        </Centered>
      ) : locked && item && parsed ? (
        <NotSharedNotice kind="removed" onBack={() => selectSession(null)} onRecheck={recheck} />
      ) : !item && org?.fetchedAt ? (
        <Centered>This cloud VM was deleted, or you no longer have access to it.</Centered>
      ) : !item ? (
        <Centered late>
          <ProcessingMark decorative className="mr-2 size-4" /> Loading the VM…
        </Centered>
      ) : deleting ? (
        <div className="p-4">
          <DeletionProgress item={item} onChanged={() => void refreshCloudCatalog(item.workspace.orgId)} onForceNeeded={() => setForcing(true)} />
          {forcing && <WorkspaceLifecycleDialog request={{ item, action: "delete" }} onClose={() => setForcing(false)} />}
        </div>
      ) : !canOpen ? (
        startFailure || startResuming ? null : <Centered>{legacyAttention ? <CloudWorkspaceAttention item={item} input={{ agentRan, connection: state.state }} onOpenSession={inspect} /> : describeWorkspace(item)}</Centered>
      ) : opened ? (
        <WorkspaceView
          key={workspaceTargetKey(opened.connection.target)}
          opened={opened}
          state={state}
          agentRequest={agentRequest.key === workspaceKey ? agentRequest.revision : 0}
          initialAgent
          onOpenSession={(sessionId) => parsed && selectCloudSession(cloudSessionKey(parsed.orgId, parsed.workspaceId, sessionId))}
        />
      ) : (
        !error && !startFailure && !startResuming && (
          <Centered late>
            <ProcessingMark decorative className="mr-2 size-4" /> Checking the VM…
          </Centered>
        )
      )}
    </main>
  );
}

function Centered({ children, late = false }: { children: React.ReactNode; /** A wait: said only once it is long enough to notice. */ late?: boolean }) {
  return <div className={cn("flex min-h-0 flex-1 items-center justify-center px-6 text-center text-support text-muted-foreground", late && "tx-late")}>{children}</div>;
}
