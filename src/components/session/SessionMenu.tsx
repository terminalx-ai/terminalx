import { revealInFileManager } from "@/lib/platform";
import { openPairPhone } from "@/lib/pairing";
import { copyText } from "@/lib/clipboard";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { useState, type ReactNode } from "react";
import { Archive, ArrowLeftRight, ArrowsExpand, CircleDot, Columns2, Copy, EllipsisVertical, FolderOpen, FolderSync, GitBranch, Link, Pencil, SessionContinue, Smartphone, SquareTerminal, Target, Unplug, UserPlus } from "@/icons";
import { message } from "@tauri-apps/plugin-dialog";
import { openTransferDialog } from "@/components/transfer/transferDialogStore";
import { openShareDialog } from "@/components/cloud/CloudShareDialog";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger, MenuShortcut } from "@/components/ui/menu";
import { RenameBranchDialog } from "@/components/layout/RenameBranchDialog";
import { api, errorMessage } from "@/lib/api";
import { useAccount } from "@/lib/account";
import { findCloudWorkspace, getCloudCatalog } from "@/lib/cloudCatalog";
import { archiveCloudSessionByKey } from "@/lib/cloudSessions";
import { workspaceWebUrl } from "@/lib/cloudWorkspaceLinks";
import { readChangesChoice } from "@/lib/changesScope";
import type { CloudSessionModel } from "@/lib/cloudSession";
import { linkMachineSessionIssue } from "@/lib/machineCatalog";
import { setMachineSessionArchived } from "@/lib/machineSessionActions";
import { machineFeatureMessage } from "@/lib/machineFeatures";
import { useDataPrivacy, PRIVACY_MESSAGE } from "@/lib/dataPrivacy";
import { openLinkIssue, openRenameSession } from "@/lib/dialogs";
import { useShortcut, useShortcutKeycaps } from "@/lib/hotkeys";
import { copyShareLink, openSessionShare } from "@/lib/localSharing";
import { showPanelTab } from "@/lib/panelTab";
import type { TransferSource } from "@/lib/projectTransfer";
import { isQuickChat } from "@/lib/quickChats";
import { archiveSession, unlinkSessionIssue, useSessionStore } from "@/lib/sessions";
import type { ShortcutId } from "@/lib/shortcuts";
import type { SessionEntry } from "@/types/session";
import { parseCloudWorkspaceKey, parseMachineKey } from "@/types/target";
import { cn } from "@/lib/cn";
import { HEADER_ICON_BUTTON } from "@/components/layout/HeaderChrome";
import { RepoMirrorButton, useRepoMirror } from "./RepoMirrorControl";

/** The tab's chat or terminal switch, as the header has it. */
export interface SessionMenuTerminalView {
  available: boolean;
  /** What the switch does now: "Open in terminal view", or back to the chat from the terminal. */
  label: string;
  toggle: () => void;
}

function failed(title: string) {
  return (error: unknown) => void message(errorMessage(error), { title, kind: "error" }).catch(() => undefined);
}

function pathBasename(path: string): string {
  const clean = path.replace(/[\\/]+$/, "");
  const parts = clean.split(/[\\/]/);
  return parts[parts.length - 1] || clean || "project";
}

/**
 * The title bar's '…' menu (PRO-397, design 02.12): what can be done to the
 * session and its branch. Each row is an action the app has elsewhere too
 * (the sidebar's menus, the Changes panel, the tab's view switch); a row
 * with a shortcut shows the keys the keymap has for it now.
 */
export function SessionMenu({ session, branch, cloud = false, cloudModel, activeTabId, terminalView, onContinue, splitItems, overflowItems, trigger = "inline", className }: {
  session: SessionEntry;
  /** The branch checked out in the session's folder, or null when detached. */
  branch: string | null;
  /** A cloud or paired-machine session has no local branch, share link or repo mirror on this Mac. */
  cloud?: boolean;
  /** Live remote session context for paired SSH/Tailscale machines and cloud workspaces. */
  cloudModel?: CloudSessionModel;
  /** Currently active agent tab id, carried when transferring conversation context. */
  activeTabId?: string | null;
  terminalView: SessionMenuTerminalView | null;
  onContinue: (() => void) | null;
  /** The rows of "Split pane", where the session's tabs can stand side by side. */
  splitItems?: ReactNode;
  /** Extra overflow items rendered at the end of the menu for narrow headers. */
  overflowItems?: ReactNode;
  /**
   * "header": ⋮ at the start of a title strip's button group, named More actions, its menu lined up with its
   * end. "inline" (the default): the quiet … beside a title.
   */
  trigger?: "inline" | "header";
  className?: string;
}) {
  // The crumb has no room for another control: starting a mirror is a row
  // here, and a running one shows in the title bar, where it can be stopped.
  const mirror = useRepoMirror(session);
  const keys = useShortcutKeycaps();
  const privacy = useDataPrivacy();
  const { status: accountStatus } = useAccount();
  const store = useSessionStore();
  const [open, setOpen] = useState(false);
  const [renamingBranch, setRenamingBranch] = useState(false);
  // What Changes compares against: the target chosen there, else the repository's default branch, as the backend picks it.
  const chosen = readChangesChoice(`local:${session.cwd}`).target;
  const [defaultBranch, setDefaultBranch] = useState<string | null>(null);
  const quick = isQuickChat(session);
  const project = store.projects.find((entry) => entry.path === session.projectPath);
  const mainBranch = (store.workspaces[session.projectPath] ?? []).find((workspace) => workspace.isMain)?.branch ?? null;
  const branchRenamable = !cloud && !quick && !!branch && project?.kind !== "folder" && !session.worktreeRemoved;
  const resolvedTabId = activeTabId ?? session.activeTab ?? session.tabs[0]?.id;
  const transferSource: TransferSource | null = (() => {
    if (cloudModel) {
      const client = cloudModel.client;
      if (!client) return null;
      if (cloudModel.machine) {
        const parsed = parseMachineKey(session.id);
        return {
          kind: "machine",
          machineId: cloudModel.machine.machineId,
          machineName: cloudModel.machine.name,
          projectId: parsed?.projectId ?? undefined,
          projectName: cloudModel.projectName || session.title || "project",
          sessionId: parsed?.sessionId ?? cloudModel.backend.logSessionId,
          tabId: resolvedTabId,
          branch,
          client,
        };
      }
      const parsed = parseCloudWorkspaceKey(session.id);
      return {
        kind: "cloud",
        orgId: cloudModel.orgId,
        workspaceId: cloudModel.workspaceId,
        workspaceName: cloudModel.workspaceName,
        projectName: cloudModel.projectName || cloudModel.workspaceName,
        sessionId: parsed?.sessionId ?? cloudModel.backend.logSessionId,
        tabId: resolvedTabId,
        branch,
        client,
      };
    }
    if (!cloud && !quick && !session.worktreeRemoved) {
      const localPath = session.cwd || session.projectPath;
      if (!localPath) return null;
      return {
        kind: "local",
        path: localPath,
        projectName: project?.name ?? pathBasename(session.projectPath || localPath),
        sessionId: session.id,
        tabId: resolvedTabId,
        branch,
      };
    }
    return null;
  })();
  const transferDisabledReason = cloudModel && !cloudModel.client
    ? (cloudModel.machine ? `Connect to ${cloudModel.machine.name} to transfer` : "Connect to this VM to transfer")
    : undefined;
  const shortcut = (id: ShortcutId) => {
    const caps = keys(id);
    return caps.length ? <span data-shortcut={id} className="contents"><MenuShortcut keys={caps} /></span> : null;
  };
  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (next && !cloud && !chosen) void api.workStatus(session.cwd).then((status) => setDefaultBranch(status.defaultBranch)).catch(() => undefined);
  };
  const cloudWorkspaceItem = cloud && cloudModel && !cloudModel.machine
    ? findCloudWorkspace(getCloudCatalog(), cloudModel.orgId, cloudModel.workspaceId)
    : null;
  const cloudOrgSlug = cloud && cloudModel && !cloudModel.machine
    ? accountStatus.organizations?.find((org) => org.id === cloudModel.orgId)?.slug
    : undefined;
  const cloudWebUrl = cloudWorkspaceItem ? workspaceWebUrl(cloudWorkspaceItem.workspace, cloudOrgSlug) : null;
  const copyCloudLink = () => {
    if (!cloudWebUrl) return;
    void copyText(cloudWebUrl).catch(failed("Could not copy a link to the workspace"));
  };
  const openCloudShare = () => {
    if (!cloudModel || cloudModel.machine) return;
    openShareDialog({
      orgId: cloudModel.orgId,
      workspaceId: cloudModel.workspaceId,
      name: cloudModel.workspaceName,
      webUrl: cloudWebUrl,
      accessMode: cloudWorkspaceItem?.workspace.accessMode,
      createdBy: cloudWorkspaceItem?.workspace.createdBy,
      canManage: cloudModel.manage,
    });
  };
  const cloudSessionKeyParsed = cloud && cloudModel && !cloudModel.machine ? parseCloudWorkspaceKey(session.id) : null;
  // Where the session is kept: a cloud workspace's runtime, or a paired machine's. Both serve the same calls.
  const machine = cloud ? cloudModel?.machine ?? null : null;
  const remoteSessionId = machine ? parseMachineKey(session.id)?.sessionId ?? null : cloudSessionKeyParsed?.sessionId ?? null;
  const canManageRemote = Boolean(remoteSessionId && cloudModel?.manage);
  const canAskRemote = Boolean(remoteSessionId && cloudModel?.client && !cloudModel.backend.readOnlyReason);
  const canLinkRemote = canAskRemote && !!cloudModel?.client?.hasCapability("session/7");
  // A machine keeps the TerminalX its owner put there: what an older one cannot do is said where one looks for it.
  const linkNeedsUpdate = machine && canAskRemote && !canLinkRemote
    ? machineFeatureMessage(machine.name, machine.record?.version ?? null, { id: "issueLinks", label: "Linking issues", capability: "session/7", action: "link issues" })
    : undefined;
  const target = chosen ?? defaultBranch;
  const linkIssue = () => openLinkIssue(session.id);
  const unlinkRemoteIssue = () => {
    if (!remoteSessionId || !cloudModel?.client) return;
    void (machine ? linkMachineSessionIssue(session.id, null) : cloudModel.client.unlinkSessionIssue(remoteSessionId))
      .catch(failed("Could not unlink the issue"));
  };
  const archiveRemote = () => void (machine ? setMachineSessionArchived(session.id, true) : archiveCloudSessionByKey(session.id))
    .catch(failed("Could not archive the session"));
  const copyLink = () => void copyShareLink(session.id).catch(failed("Could not copy a link to the session"));
  useShortcut("session.linkIssue", linkIssue, { enabled: ((!cloud && !quick) || canLinkRemote) && !session.issue });
  useShortcut("session.copyLink", copyLink, { enabled: !cloud && !privacy.enabled });
  useShortcut("session.copyLink", copyCloudLink, { enabled: cloud && !!cloudModel && !cloudModel.machine && !!cloudWebUrl && !privacy.enabled });
  return (
    <>
      {trigger === "inline" && mirror.on && <RepoMirrorButton mirror={mirror} />}
      {mirror.dialog}
      {renamingBranch && branch && (
        <RenameBranchDialog
          projectPath={session.projectPath}
          branch={branch}
          label={project?.branchLabels?.[branch]}
          canRenameBranch={branch !== mainBranch}
          onClose={() => setRenamingBranch(false)}
        />
      )}
      <DropdownMenu open={open} onOpenChange={onOpenChange}>
        <WithTooltip label={trigger === "header" ? "More actions" : "Session actions"}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size={trigger === "header" ? "icon-sm" : "icon-xs"}
              aria-label="Session actions"
              className={cn(trigger === "header" ? cn(HEADER_ICON_BUTTON, "shrink-0") : "ml-0.5 shrink-0 text-faint transition-colors hover:bg-surface-hover hover:text-foreground", className)}
              data-testid="session-menu-trigger"
            >
              <EllipsisVertical />
            </Button>
          </DropdownMenuTrigger>
        </WithTooltip>
        <DropdownMenuContent align={trigger === "header" ? "end" : "start"} className="min-w-[16rem] max-w-[22rem] shadow-elevated" data-testid="session-menu">
          {!cloud && (
            <DropdownMenuItem data-row="rename-session" onSelect={() => openRenameSession(session.id)}>
              <Pencil /> Rename session…
            </DropdownMenuItem>
          )}
          {!cloud && !quick && (session.issue ? (
            <DropdownMenuItem data-row="link-issue" onSelect={() => void unlinkSessionIssue(session.id).catch(failed("Could not unlink the issue"))}>
              <Unplug /> Unlink {session.issue.identifier}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem data-row="link-issue" onSelect={linkIssue}>
              <CircleDot /> Link issue
              {shortcut("session.linkIssue")}
            </DropdownMenuItem>
          ))}
          {!cloud && (
            <>
              {/* A link is shared from an account. Signed out, Share… is the one that offers the sign-in. */}
              {accountStatus.state === "signed-in" && (
                <DropdownMenuItem data-row="copy-link" disabled={privacy.enabled} title={privacy.enabled ? PRIVACY_MESSAGE : undefined} onSelect={copyLink}>
                  <Link /> Copy link
                  {shortcut("session.copyLink")}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem data-row="share" disabled={privacy.enabled} title={privacy.enabled ? PRIVACY_MESSAGE : undefined} onSelect={() => openSessionShare(session.id)}>
                <UserPlus /> Share…
              </DropdownMenuItem>
            </>
          )}
          {cloud && cloudModel && (
            <>
              {canManageRemote && (
                <DropdownMenuItem data-row="rename-session" onSelect={() => openRenameSession(session.id)}>
                  <Pencil /> Rename session…
                </DropdownMenuItem>
              )}
              {linkNeedsUpdate && (
                <DropdownMenuItem data-row="link-issue" disabled title={linkNeedsUpdate} className="items-start">
                  <CircleDot className="mt-0.5" />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span>Link issue</span>
                    <span className="text-support">{linkNeedsUpdate}</span>
                  </span>
                </DropdownMenuItem>
              )}
              {canLinkRemote && (session.issue ? (
                <DropdownMenuItem data-row="link-issue" onSelect={unlinkRemoteIssue}>
                  <Unplug /> Unlink {session.issue.identifier}
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem data-row="link-issue" onSelect={linkIssue}>
                  <CircleDot /> Link issue
                  {shortcut("session.linkIssue")}
                </DropdownMenuItem>
              ))}
              {cloudWebUrl && (
                <DropdownMenuItem data-row="copy-link" disabled={privacy.enabled} title={privacy.enabled ? PRIVACY_MESSAGE : undefined} onSelect={copyCloudLink}>
                  <Link /> Copy link
                  {shortcut("session.copyLink")}
                </DropdownMenuItem>
              )}
              {/* Sharing is an organization's: a paired machine belongs to none. */}
              {!machine && <DropdownMenuItem data-row="share" disabled={privacy.enabled} title={privacy.enabled ? PRIVACY_MESSAGE : undefined} onSelect={openCloudShare}>
                <UserPlus /> Share VM…
              </DropdownMenuItem>}
              {(!machine || canManageRemote || canAskRemote) && <DropdownMenuSeparator />}
            </>
          )}
          {/* A running mirror is in the title bar, where it is stopped; the menu only starts one. */}
          {!cloud && mirror.eligible && !mirror.on && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem data-row="mirror" className="items-start" onSelect={mirror.show}>
                <FolderSync className="mt-0.5" />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span>Mirror into repo root</span>
                  <span className="text-support text-muted-foreground">Test these changes from the main checkout</span>
                </span>
              </DropdownMenuItem>
            </>
          )}
          {!cloud && <DropdownMenuSeparator />}
          {!cloud && <DropdownMenuItem onSelect={() => void revealItemInDir(session.cwd).catch(failed("Could not reveal the workspace"))}><FolderOpen /> {revealInFileManager}</DropdownMenuItem>}
          {(transferSource || transferDisabledReason) && (
            <DropdownMenuItem
              data-testid="session-menu-transfer"
              disabled={!transferSource}
              title={transferDisabledReason}
              onSelect={() => { if (transferSource) openTransferDialog(transferSource); }}
            >
              <ArrowLeftRight /> Transfer to another machine…
            </DropdownMenuItem>
          )}
          {onContinue && <DropdownMenuItem onSelect={onContinue}><SessionContinue /> Continue in a new session…</DropdownMenuItem>}
          {!cloud && <DropdownMenuItem onSelect={() => openPairPhone()}><Smartphone /> Pair a phone…</DropdownMenuItem>}
          <DropdownMenuSeparator />
          {/* What concerns the branch, and what concerns the view, each one step down: the first list is what you do to the session. */}
          {(branch || (!cloud && !quick)) && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-row="branch"><GitBranch /> <span className="min-w-0 flex-1 truncate">Branch</span></DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[15rem]">
                {branch && <DropdownMenuItem onSelect={() => void copyText(branch).catch(failed("Could not copy the branch name"))}><Copy /> Copy branch name</DropdownMenuItem>}
          {branchRenamable && (
                <DropdownMenuItem data-row="rename-branch" onSelect={() => setRenamingBranch(true)}>
                  <GitBranch /> Rename branch…
                </DropdownMenuItem>
              )}
                {!cloud && !quick && (
              <DropdownMenuItem data-row="target" onSelect={() => showPanelTab("changes")} title="Changes compares against this branch. Choose another in the Changes panel.">
                    <Target /> Target branch
                    <span className="ml-auto min-w-0 truncate pl-4 font-mono text-code text-muted-foreground" data-testid="session-menu-target">{target ?? "automatic"}</span>
                  </DropdownMenuItem>
                )}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          {splitItems && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-row="split" data-testid="session-menu-split-pane"><Columns2 /> <span className="min-w-0 flex-1 truncate">Split pane</span></DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-56">{splitItems}</DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          {overflowItems && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-row="view"><ArrowsExpand /> <span className="min-w-0 flex-1 truncate">View</span></DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="min-w-[15rem]">{overflowItems}</DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          {(!cloud || terminalView) && <DropdownMenuSeparator />}
          {terminalView && (
            <DropdownMenuItem data-row="terminal-view" disabled={!terminalView.available} onSelect={() => terminalView.toggle()}>
              <SquareTerminal /> {terminalView.label}
              {shortcut("session.toggleTerminalView")}
            </DropdownMenuItem>
          )}
          {!cloud && (
            <DropdownMenuItem data-row="archive" onSelect={() => void archiveSession(session.id, true).catch(failed("Could not archive the session"))}>
              <Archive /> Archive session
              {shortcut("session.archive")}
            </DropdownMenuItem>
          )}
          {canManageRemote && (
            <DropdownMenuItem data-row="archive" onSelect={archiveRemote}>
              <Archive /> Archive session
              {shortcut("session.archive")}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {trigger === "header" && mirror.on && <RepoMirrorButton mirror={mirror} />}
    </>
  );
}
