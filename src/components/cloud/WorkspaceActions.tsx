import { setupWorkspaceSsh, removeWorkspaceSsh, SSH_EDITORS } from "@/lib/cloudSsh";
import { EditorButtonNote, openEditorDialog, useEditorOpen } from "@/components/cloud/CloudEditorOpen";
import { phase2Ready } from "@/lib/phase2Readiness";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { isWindows } from "@/lib/platform";
import { copyText } from "@/lib/clipboard";
import { mayReassign, useWorkspacePreferencesAvailable, WorkspaceFollowItem, WorkspaceReassignDialog } from "./WorkspaceFollowing";
import { useAccount } from "@/lib/account";
import { useCloudCatalog } from "@/lib/cloudCatalog";
import { useState } from "react";
import { Archive, ArchiveRestore, CalendarClock, Clock, Link, Copy, Info, Lock, RotateCcw, Pause, Play, Sparkles, SquareTerminal, Trash2, Users } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { copyWorkspaceLink, workspaceWebUrl } from "@/lib/cloudWorkspaceLinks";
import { useShortcutKeys } from "@/lib/hotkeys";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CloudWorkspaceDetailsCard } from "./CloudWorkspaceDetails";
import { WorkspaceRestartDialog } from "./WorkspaceActionsRestart";
import { canRestartWorkspace, detailsScope, useWorkspaceDetailsAvailable } from "@/lib/cloudWorkspaceDetails";
import { showError } from "@/lib/errorToasts";
import {
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from "@/components/ui/menu";
import { CloudWorkspaceLifecycleDialog, actionsFor, type LifecycleAction } from "@/components/cloud/CloudWorkspaceLifecycle";
import { openCloudAntigravitySignInDialog } from "@/components/cloud/CloudAntigravitySignInDialog";
import { openSchedulesDialog } from "@/components/cloud/CloudSchedulesDialog";
import { openShareDialog } from "@/components/cloud/CloudShareDialog";
import { api, type CloudWorkspaceIdleSuspend, type CloudWorkspaceListItem } from "@/lib/api";
import { applyCloudSnapshot, cloudOrgArg, refreshCloudCatalog, resumeCloudWorkspace, unarchiveCloudWorkspace } from "@/lib/cloudCatalog";
import { idleSuspendCapNote, idleSuspendChoices, idleSuspendLabel } from "@/lib/idleSuspend";
import { LIFECYCLE_ADMIN_REASON, VISIBILITY_ADMIN_REASON, workspaceAuthority } from "@/lib/cloudCollab";
import { closeCloudConnection } from "@/lib/cloudConnections";
import { lifecycleErrorMessage, noteCloudWorkspaceDeleted } from "@/lib/cloudLifecycle";
import { deriveCloudActivity } from "@/lib/cloudRowState";
import { useSchedulesOffer } from "@/lib/cloudSchedules";
import { errorCode } from "@/lib/cloudTerminals";
import { selectCloudWorkspace } from "@/lib/sessions";

/**
 * A cloud workspace's actions, used wherever the workspace shows: a
 * project's "…" menu, a VM group row, and a cloud session's location chip.
 * Details, copy and restart when the native readiness gate offers them.
 * Sharing (Share… for whoever manages shares, else a read-only list),
 * then scheduled tasks for the owners and admins the server offers them to,
 * then the lifecycle (Stop, Wake, Archive, Delete) for the owners and
 * admins the server lets run it. Stop, Archive and Delete go through the
 * existing confirmation dialog; Wake is the one explicit wake.
 */

export type LifecycleRequest = { item: CloudWorkspaceListItem; action: LifecycleAction | "restart" | "details" | "copy-machine" | "copy-info" | "reassign" };

export function WorkspaceActionItems({
  item,
  onLifecycle,
  run,
  archived = false,
  detailsAllowed = true,
}: {
  item: CloudWorkspaceListItem;
  onLifecycle: (request: LifecycleRequest) => void;
  run: (work: () => Promise<void>) => void;
  archived?: boolean;
  detailsAllowed?: boolean;
}) {
  const detailsAvailable = useWorkspaceDetailsAvailable(item.workspace.orgId);
  const preferencesAvailable = useWorkspacePreferencesAvailable(item.workspace.orgId);
  const copyKeys = useShortcutKeys("workspace.copyLink");
  const { status } = useAccount();
  const orgSlug = status.organizations?.find((candidate) => candidate.id === item.workspace.orgId)?.slug;
  const catalog = useCloudCatalog();
  const org = catalog.orgs[item.workspace.orgId];
  const current = org?.source === "live" && !org.error ? org.workspaces.find((row) => row.workspace.id === item.workspace.id) : undefined;
  const reassign = preferencesAvailable && current && !current.workspace.archivedAt && !current.workspace.deletedAt
    && current.workspace.state !== "archived" && current.workspace.state !== "destroyed"
    && mayReassign(current, catalog.viewerUserId, status.organizations?.find((org) => org.id === item.workspace.orgId)?.role);
  const state = deriveCloudActivity(item);
  const actions = actionsFor(item);
  const busy = state.tone === "changing";
  const { workspace } = item;
  // What the server enforces (PRO-30, saas §21): the lifecycle is an owner's
  // or admin's; anyone with a role reads who it is shared with; owners,
  // admins and the creator change that. Nobody is offered an action that
  // would only be refused.
  const authority = workspaceAuthority(workspace);
  const privateMode = useDataPrivacy().enabled;
  const sshAvailable = !isWindows && !privateMode && phase2Ready(status, workspace.orgId, "workspaceSsh");
  const sshRole = current?.workspace.you;
  const canSetUpSsh = current?.workspace.state === "ready"
    && (sshRole?.role === "manager" || (sshRole?.role === "driver" && sshRole.canApprove));
  const sshTarget = { orgId: workspace.orgId, workspaceId: workspace.id };
  const editorOpening = useEditorOpen(workspace.id)?.phase === "opening";
  const primaryDirectory = (current ?? item).workspace.repositories?.find((repository) => repository.primary)?.targetDirectory ?? null;
  const present = !archived && workspace.state !== "destroyed" && !workspace.deletedAt;
  // A private workspace is shared from here too: the dialog makes it visible
  // to the organization with the first person added. Someone who cannot
  // manage shares has a list to read only once it is organization-visible.
  const shareable = present && (authority.manageShares || (authority.viewShares && workspace.accessMode === "organization"));
  const sharedWith = workspace.sharedWith ?? 0;
  const lifecycle = authority.lifecycle;
  // Sharing a private workspace means making it organization-visible first,
  // which takes managing it. Against a server from before PRO-73 a creator
  // who is a plain member manages shares only: they are told so here,
  // instead of being walked into a refusal.
  const shareBlocked = workspace.accessMode === "private" && authority.manageShares && !authority.lifecycle;
  // Scheduled tasks (PRO-37) are an owner's or admin's, and exist only on a
  // server that has them turned on. Whether both hold is the server's to
  // say: the item appears once it has, and never for someone it would refuse.
  // A private workspace's tasks are its creator's alone, so for one the
  // server is asked about that workspace too: an admin it is only shared
  // with is not shown the item.
  const schedules = useSchedulesOffer(workspace.orgId, lifecycle && present, workspace.accessMode === "private" ? workspace.id : null) === "offered" && lifecycle && present;
  const offersLifecycle =
    (workspace.state === "suspended" && !archived) || (actions.includes("stop") && !archived) || actions.includes("archive") || archived || actions.includes("delete");
  return (
    <>
      {detailsAvailable && detailsAllowed && present && <>
        <DropdownMenuItem onSelect={() => onLifecycle({ item, action: "details" })}><Info /> VM details…</DropdownMenuItem>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger><Copy /> Copy details</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            <DropdownMenuItem onSelect={() => onLifecycle({ item, action: "copy-info" })}>Copy VM info</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onLifecycle({ item, action: "copy-machine" })}>Copy machine ID</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {canRestartWorkspace(item) && <DropdownMenuItem onSelect={() => onLifecycle({ item, action: "restart" })}><RotateCcw /> Restart VM…</DropdownMenuItem>}
        <DropdownMenuSeparator />
      </>}
      {present && reassign && current && <DropdownMenuItem onSelect={() => onLifecycle({ item: current, action: "reassign" })}><Users /> Reassign to…</DropdownMenuItem>}
      {present && detailsAllowed && <WorkspaceFollowItem item={item} />}
      {present && workspaceWebUrl(workspace, orgSlug) && (
        <DropdownMenuItem onSelect={() => void run(async () => { await copyWorkspaceLink(workspace, orgSlug); })}>
          <Link /> Copy link <span className="ml-auto text-support text-faint">{copyKeys.join("")}</span>
        </DropdownMenuItem>
      )}
      {shareable && shareBlocked && (
        <DropdownMenuItem disabled title={VISIBILITY_ADMIN_REASON} data-testid="cloud-share-locked">
          <Users />
          <span className="flex min-w-0 flex-col">
            <span>Share…</span>
            <span className="whitespace-normal text-support text-faint">{VISIBILITY_ADMIN_REASON}</span>
          </span>
        </DropdownMenuItem>
      )}
      {shareable && !shareBlocked && (
        <DropdownMenuItem
          onSelect={() =>
            openShareDialog({
              orgId: workspace.orgId,
              workspaceId: workspace.id,
              name: workspace.name,
              webUrl: workspaceWebUrl(workspace, orgSlug),
              accessMode: workspace.accessMode,
              createdBy: workspace.createdBy ?? null,
              canManage: authority.manageShares,
            })
          }
        >
          <Users /> {authority.manageShares ? "Share…" : "Who has access…"}
          {sharedWith > 0 && <span className="ml-auto text-support text-faint">{sharedWith}</span>}
        </DropdownMenuItem>
      )}
      {/* Design 14.06: the workspace in an editor over SSH. The same setup runs first, so the same people may.
          The status dialog shows the setup's progress and any error; one open runs at a time. Taking the setup away
          again stays with whoever set it up here, whatever their role is now. */}
      {sshAvailable && present && (
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="cloud-ssh-menu"><SquareTerminal /> Editor and SSH</DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {canSetUpSsh && SSH_EDITORS.map(({ id, label }) => (
              <DropdownMenuItem key={id} data-testid={`cloud-open-in-${id}`} disabled={editorOpening}
                onSelect={() => openEditorDialog({ ...sshTarget, name: item.workspace.name, preferredRepo: primaryDirectory }, id)}>
                Open in {label}
                <span className="ml-auto"><EditorButtonNote editor={id} /></span>
              </DropdownMenuItem>
            ))}
            {canSetUpSsh && <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => run(async () => copyText(await setupWorkspaceSsh(sshTarget)))}>Set up SSH and copy command</DropdownMenuItem>
            </>}
            <DropdownMenuItem onSelect={() => run(() => removeWorkspaceSsh(sshTarget))}>Remove SSH setup</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      )}
      {schedules && (
        <DropdownMenuItem onSelect={() => openSchedulesDialog({ orgId: workspace.orgId, workspaceId: workspace.id, name: workspace.name })}>
          <CalendarClock /> Scheduled tasks…
        </DropdownMenuItem>
      )}
      {lifecycle && present && workspace.state === "ready" && (
        <DropdownMenuItem onSelect={() => openCloudAntigravitySignInDialog({ orgId: workspace.orgId, workspaceId: workspace.id, name: workspace.name })}>
          <Sparkles /> Sign in to Antigravity…
        </DropdownMenuItem>
      )}
      {/* How long it may sit idle (PRO-410): whoever manages it, on a server that reports the window. A preparation workspace keeps its own. */}
      {lifecycle && present && !workspace.preparation && typeof workspace.idleSuspendMinutes === "number" && (
        <IdleSuspendItems item={item} run={run} />
      )}
      {present && offersLifecycle && <DropdownMenuSeparator />}
      {lifecycle && workspace.state === "suspended" && !archived && (
        <DropdownMenuItem disabled={busy} onSelect={() => void run(() => resumeCloudWorkspace(item))}>
          <Play /> Wake
        </DropdownMenuItem>
      )}
      {lifecycle && actions.includes("stop") && !archived && (
        <DropdownMenuItem disabled={busy} onSelect={() => onLifecycle({ item, action: "stop" })}>
          <Pause /> Stop
        </DropdownMenuItem>
      )}
      {/* The long label wraps rather than being cut off at the menu's edge. */}
      {lifecycle && actions.includes("archive") && (
        <DropdownMenuItem disabled={busy} className="whitespace-normal" onSelect={() => onLifecycle({ item, action: "archive" })}>
          <Archive /> {archived ? "Retry archive" : "Archive… (stops compute, deleted after 30 days)"}
        </DropdownMenuItem>
      )}
      {lifecycle && archived && (
        <DropdownMenuItem disabled={busy} onSelect={() => void run(() => unarchiveCloudWorkspace(item).then(() => refreshCloudCatalog()))}>
          <ArchiveRestore /> Unarchive
        </DropdownMenuItem>
      )}
      {lifecycle && actions.includes("delete") && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem destructive disabled={state.label === "Deleting"} onSelect={() => onLifecycle({ item, action: "delete" })}>
            <Trash2 /> Delete…
          </DropdownMenuItem>
        </>
      )}
      {/* Destructive items are hidden, not disabled; one line says who has them, so the menu is never empty or silent. */}
      {!lifecycle && offersLifecycle && (
        <DropdownMenuItem disabled data-testid="cloud-lifecycle-locked">
          <Lock /> <span className="whitespace-normal text-body">{LIFECYCLE_ADMIN_REASON}</span>
        </DropdownMenuItem>
      )}
    </>
  );
}

/**
 * "Stop when idle" for an existing workspace (PRO-410). The choices are read
 * when the submenu opens: the server's, under the organization's cap, so
 * Never is missing exactly when the cap forbids it, and the note says why.
 * Choosing one changes it at once; the list then shows the new window.
 */
function IdleSuspendItems({ item, run }: { item: CloudWorkspaceListItem; run: (work: () => Promise<void>) => void }) {
  const { workspace } = item;
  const [view, setView] = useState<CloudWorkspaceIdleSuspend | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const load = () => {
    setFailed(null);
    api
      .cloudWorkspaceIdleSuspend(workspace.id, cloudOrgArg(workspace.orgId))
      .then(setView)
      .catch((e: unknown) => setFailed(lifecycleErrorMessage(errorCode(e))));
  };
  const current = view?.idleSuspendMinutes ?? workspace.idleSuspendMinutes ?? null;
  const choices = idleSuspendChoices(view?.allowedIdleSuspendMinutes ?? []);
  const note = view ? idleSuspendCapNote(view.maxIdleSuspendMinutes, choices) : null;
  const change = (minutes: number) =>
    run(async () => {
      try {
        await api.cloudWorkspaceSetIdleSuspend(workspace.id, minutes, cloudOrgArg(workspace.orgId));
      } finally {
        // A change with no answer may still have landed: the list is read again either way.
        void refreshCloudCatalog(workspace.orgId);
      }
    });
  return (
    <DropdownMenuSub onOpenChange={(open) => open && load()}>
      <DropdownMenuSubTrigger data-testid="cloud-idle-menu">
        <Clock /> Stop when idle
        {current !== null && <span className="ml-auto pl-3 text-support text-faint">{idleSuspendLabel(current)}</span>}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-w-64">
        {!view && !failed && (
          <DropdownMenuItem disabled>
            <ProcessingMark size="icon" tone="current" decorative /> Loading…
          </DropdownMenuItem>
        )}
        {failed && (
          <DropdownMenuItem disabled className="whitespace-normal text-body">
            {failed}
          </DropdownMenuItem>
        )}
        {view && (
          <DropdownMenuRadioGroup value={current === null ? "" : String(current)} onValueChange={(value) => change(Number(value))}>
            {choices.map((minutes) => (
              <DropdownMenuRadioItem key={minutes} value={String(minutes)} data-testid={`cloud-idle-choice-${minutes}`}>
                {idleSuspendLabel(minutes)}
              </DropdownMenuRadioItem>
            ))}
            {/* A window the cap no longer admits (set before the cap): shown as it is, not offered again. */}
            {current !== null && !choices.includes(current) && (
              <DropdownMenuRadioItem value={String(current)} disabled>
                {idleSuspendLabel(current)} (not allowed any more)
              </DropdownMenuRadioItem>
            )}
          </DropdownMenuRadioGroup>
        )}
        {note && <DropdownMenuLabel className="whitespace-normal text-body font-normal">{note}</DropdownMenuLabel>}
        {view && <DropdownMenuLabel className="whitespace-normal text-body font-normal">An agent at work or waiting for an approval counts as activity.</DropdownMenuLabel>}
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/** The confirmation dialog for a requested action; a deleted workspace's connection is closed after. */
export function WorkspaceLifecycleDialog({ request, onClose }: { request: LifecycleRequest; onClose: () => void }) {
  if (request.action === "reassign") return <WorkspaceReassignDialog key={`${request.item.workspace.orgId}:${request.item.workspace.id}`} item={request.item} onClose={onClose} />;
  if (request.action === "restart") return <WorkspaceRestartDialog item={request.item} onClose={onClose} />;
  if (request.action === "details" || request.action === "copy-machine" || request.action === "copy-info") {
    return <WorkspaceDetailsDialog key={JSON.stringify([request.item.workspace.orgId, request.item.workspace.id, request.action])}
      item={request.item} action={request.action} onClose={onClose} />;
  }
  return (
    <CloudWorkspaceLifecycleDialog
      item={request.item}
      initial={request.action}
      onClose={onClose}
      onDone={(snapshot, done) => {
        onClose();
        // The action performed, not the one the dialog was opened for: the person may have switched.
        if (done.action === "delete") {
          // Deleted: nothing is left to connect to, and a session still open on it says so.
          noteCloudWorkspaceDeleted(request.item.workspace.orgId, request.item.workspace.id);
          closeCloudConnection({ orgId: request.item.workspace.orgId, workspaceId: request.item.workspace.id });
          if (snapshot?.workspace) applyCloudSnapshot(snapshot, done.requestedAt);
        } else if (snapshot?.workspace) {
          // Stopping or archiving: the row and the header say so at once. An open
          // session keeps its connection, which follows the machine down and, when
          // someone wakes the workspace again, back up (closing it here left that
          // session on a dead client for good).
          applyCloudSnapshot(snapshot, done.requestedAt);
        }
        void refreshCloudCatalog(request.item.workspace.orgId);
      }}
      onExport={() => {
        onClose();
        selectCloudWorkspace(`cloud:${request.item.workspace.orgId}:${request.item.workspace.id}`);
      }}
    />
  );
}

/** Run a lifecycle call, keeping its error for the caller to show. */
export function useLifecycleRun(): [string | null, (work: () => Promise<void>) => void] {
  const [error, setError] = useState<string | null>(null);
  const run = (work: () => Promise<void>) => {
    setError(null);
    void work().catch((e: unknown) => setError(lifecycleErrorMessage(errorCode(e))));
  };
  return [error, run];
}

function WorkspaceDetailsDialog({ item, action, onClose }: {
  item: CloudWorkspaceListItem;
  action: "details" | "copy-machine" | "copy-info";
  onClose: () => void;
}) {
  const available = useWorkspaceDetailsAvailable(item.workspace.orgId);
  const [owner] = useState(detailsScope);
  const [restart, setRestart] = useState(false);
  if (!available || owner !== detailsScope()) return null;
  if (restart) return <WorkspaceRestartDialog item={item} onClose={onClose} />;
  return <Dialog open onOpenChange={(open) => !open && onClose()}>
    <DialogContent>
      <DialogHeader><DialogTitle>VM details</DialogTitle><DialogDescription>Original setup and current connected resources.</DialogDescription></DialogHeader>
      <CloudWorkspaceDetailsCard item={item}
        initialCopy={action === "copy-machine" ? "machine" : action === "copy-info" ? "info" : undefined}
        onInitialCopy={(message) => {
          showError("", undefined, { title: message, tone: "success", key: "workspace-details-copy" });
          onClose();
        }}
        onRestart={() => setRestart(true)} />
    </DialogContent>
  </Dialog>;
}
