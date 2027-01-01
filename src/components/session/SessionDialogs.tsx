import { useEffect, useRef, useState } from "react";
import { FolderGit2, FolderOpen } from "@/icons";
import { homeShort, useHome } from "@/lib/homePath";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api, errorMessage, type QuickChatScratch } from "@/lib/api";
import { cn } from "@/lib/cn";
import { closeLinkIssue, closeLinkPr, closeMoveToProject, closeRenameSession, useDialogs } from "@/lib/dialogs";
import { conversationTitle, moveQuickChatToProject, renameConversation, useSessionStore } from "@/lib/sessions";
import type { SessionEntry } from "@/types/session";
import { cloudWorkspaceKey, cloudWorkspaceRoot, isMachineKey, machineProjectKey, parseCloudWorkspaceKey, parseMachineKey } from "@/types/target";
import { LocalSectionDialogs } from "./LocalSectionDialogs";
import { TabDialogs } from "./TabDialogs";
import { LinkIssueDialog } from "./LinkIssueDialog";
import { LinkPrDialog } from "./LinkPrDialog";

/**
 * Dialogs about one session that any window can open: rename, moving a
 * quick chat into a project, linking it to an issue, and the ones about its
 * workspace's tabs.
 * Mounted once per window, beside the other app-level dialogs.
 */
export function SessionDialogs() {
  const dialogs = useDialogs();
  const sessions = useSessionStore().sessions;
  const renaming = sessions.find((session) => session.id === dialogs.renameSession);
  const renamingCloudKey = !renaming && dialogs.renameSession && parseCloudWorkspaceKey(dialogs.renameSession)?.sessionId
    ? dialogs.renameSession
    : null;
  const moving = sessions.find((session) => session.id === dialogs.moveToProject);
  const linking = sessions.find((session) => session.id === dialogs.linkIssue);
  const linkingCloudKey = !linking && dialogs.linkIssue && parseCloudWorkspaceKey(dialogs.linkIssue)?.sessionId
    ? dialogs.linkIssue
    : null;
  // A session on a paired machine: its machine keeps the name and the issue.
  const renamingMachineKey = !renaming && !renamingCloudKey && isMachineKey(dialogs.renameSession)
    ? dialogs.renameSession
    : null;
  const linkingMachineKey = !linking && !linkingCloudKey && isMachineKey(dialogs.linkIssue)
    ? dialogs.linkIssue
    : null;
  const linkingPr = sessions.find((session) => session.id === dialogs.linkPr);
  return (
    <>
      {renaming && (
        <RenameSessionDialog
          key={renaming.id}
          shown={conversationTitle(renaming)}
          onSave={(wanted) => renameConversation(renaming, wanted)}
          onClose={closeRenameSession}
        />
      )}
      {renamingCloudKey && (
        <CloudRenameSessionDialog key={renamingCloudKey} sessionKey={renamingCloudKey} onClose={closeRenameSession} />
      )}
      {renamingMachineKey && (
        <MachineRenameSessionDialog key={renamingMachineKey} sessionKey={renamingMachineKey} onClose={closeRenameSession} />
      )}
      {moving && <MoveToProjectDialog key={moving.id} session={moving} onClose={closeMoveToProject} />}
      {linking && <LinkIssueDialog key={linking.id} session={linking} onClose={closeLinkIssue} />}
      {linkingCloudKey && <CloudLinkIssueDialog key={linkingCloudKey} sessionKey={linkingCloudKey} onClose={closeLinkIssue} />}
      {linkingMachineKey && <MachineLinkIssueDialog key={linkingMachineKey} sessionKey={linkingMachineKey} onClose={closeLinkIssue} />}
      {linkingPr && <LinkPrDialog key={linkingPr.id} session={linkingPr} onClose={closeLinkPr} />}
      <TabDialogs />
      <LocalSectionDialogs />
    </>
  );
}

function MachineRenameSessionDialog({ sessionKey, onClose }: { sessionKey: string; onClose: () => void }) {
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void import("@/lib/machineCatalog").then(({ findMachineSession }) => {
      if (!active) return;
      const found = findMachineSession(sessionKey);
      if (found) setShown(found.title);
    });
    return () => { active = false; };
  }, [sessionKey]);
  if (shown === null) return null;
  return (
    <RenameSessionDialog
      shown={shown}
      onSave={async (title) => {
        const { updateMachineSession } = await import("@/lib/machineCatalog");
        await updateMachineSession(sessionKey, { title });
      }}
      onClose={onClose}
    />
  );
}

/** The dialog reads a session's title and project; everything else it needs is asked of the machine. */
function MachineLinkIssueDialog({ sessionKey, onClose }: { sessionKey: string; onClose: () => void }) {
  const [title, setTitle] = useState<string | null>(null);
  const parsed = parseMachineKey(sessionKey);
  useEffect(() => {
    let active = true;
    if (!parsed?.projectId) return;
    void import("@/lib/machineCatalog").then(({ findMachineSession }) => {
      if (!active) return;
      const found = findMachineSession(sessionKey);
      if (found) setTitle(found.title);
    });
    return () => { active = false; };
  }, [sessionKey, parsed?.projectId]);
  if (!parsed?.projectId || title === null) return null;
  const project = machineProjectKey(parsed.machineId, parsed.projectId);
  const session: SessionEntry = { id: sessionKey, title, projectPath: project, cwd: project, worktreeRemoved: false, created: "", modified: "", archived: false, pinned: false, tabs: [] };
  return (
    <LinkIssueDialog
      session={session}
      onLink={async (issue) => {
        if (issue.provider !== "github" && issue.provider !== "linear" && issue.provider !== "jira") throw new Error("Unsupported issue provider.");
        const { linkMachineSessionIssue } = await import("@/lib/machineCatalog");
        await linkMachineSessionIssue(sessionKey, { ...issue, provider: issue.provider });
      }}
      onClose={onClose}
    />
  );
}

function CloudLinkIssueDialog({ sessionKey, onClose }: { sessionKey: string; onClose: () => void }) {
  const [title, setTitle] = useState<string | null>(null);
  const parsed = parseCloudWorkspaceKey(sessionKey);
  useEffect(() => {
    let active = true;
    if (!parsed?.sessionId) {
      setTitle("Untitled session");
      return;
    }
    void Promise.all([import("@/lib/cloudSessions"), import("@/lib/cloudCatalog")]).then(([cs, cc]) => {
      if (!active) return;
      const fromLive = cs.liveCloudSessionList(parsed.orgId, parsed.workspaceId)?.find((entry) => entry.id === parsed.sessionId);
      const fromCache = cc.getCloudCatalog().orgs[parsed.orgId]?.sessions[parsed.workspaceId]?.sessions.find((entry) => entry.id === parsed.sessionId);
      setTitle(fromLive?.title ?? fromCache?.title ?? "Untitled session");
    });
    return () => { active = false; };
  }, [parsed?.orgId, parsed?.workspaceId, parsed?.sessionId]);

  if (!parsed?.sessionId || title === null) return null;
  const remoteRoot = cloudWorkspaceRoot(parsed.orgId, parsed.workspaceId);
  const placeholder = {
    id: sessionKey,
    title,
    projectPath: remoteRoot,
    cwd: remoteRoot,
    branch: "",
    tabs: [],
    activeTab: "",
    created: "",
    modified: "",
  } as unknown as SessionEntry;

  return (
    <LinkIssueDialog
      session={placeholder}
      onLink={async (issue) => {
        const { connectedCloudClient } = await import("@/lib/cloudConnections");
        const client = connectedCloudClient(cloudWorkspaceKey(parsed.orgId, parsed.workspaceId));
        if (!client) throw new Error("Connect to this VM to link an issue.");
        if (!client.hasCapability("session/7")) {
          throw new Error("Update this VM's runtime to link issues.");
        }
        if (issue.provider !== "github" && issue.provider !== "linear" && issue.provider !== "jira") {
          throw new Error("Unsupported issue provider.");
        }
        await client.linkSessionIssue(parsed.sessionId!, { ...issue, provider: issue.provider });
      }}
      onClose={onClose}
    />
  );
}

function CloudRenameSessionDialog({ sessionKey, onClose }: { sessionKey: string; onClose: () => void }) {
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    const parsed = parseCloudWorkspaceKey(sessionKey);
    if (!parsed?.sessionId) {
      setShown("Untitled session");
      return;
    }
    void Promise.all([import("@/lib/cloudSessions"), import("@/lib/cloudCatalog")]).then(([cs, cc]) => {
      if (!active) return;
      const fromLive = cs.liveCloudSessionList(parsed.orgId, parsed.workspaceId)?.find((entry) => entry.id === parsed.sessionId);
      const fromCache = cc.getCloudCatalog().orgs[parsed.orgId]?.sessions[parsed.workspaceId]?.sessions.find((entry) => entry.id === parsed.sessionId);
      setShown(fromLive?.title ?? fromCache?.title ?? "Untitled session");
    });
    return () => { active = false; };
  }, [sessionKey]);
  if (shown === null) return null;
  return (
    <RenameSessionDialog
      shown={shown}
      onSave={async (wanted) => {
        const { renameCloudSessionByKey } = await import("@/lib/cloudSessions");
        await renameCloudSessionByKey(sessionKey, wanted);
      }}
      onClose={onClose}
    />
  );
}

function RenameSessionDialog({
  shown,
  onSave,
  onClose,
}: {
  shown: string;
  onSave: (title: string) => Promise<void>;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(shown);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.select();
  }, []);
  const wanted = title.trim();
  const save = async () => {
    if (!wanted || saving) return;
    if (wanted === shown) return onClose();
    setSaving(true);
    setError(null);
    try {
      await onSave(wanted);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setSaving(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent width="max-w-[26rem]" onEscapeKeyDown={(e) => e.stopPropagation()}>
        <DialogHeader>
          <DialogTitle className="text-heading font-semibold">Rename session</DialogTitle>
          <DialogDescription className="sr-only">Give the session another title.</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <input
            ref={input}
            aria-label="Session title"
            value={title}
            maxLength={200}
            onChange={(e) => setTitle(e.target.value)}
            className="w-full rounded-md border border-border bg-well px-2.5 py-1.5 text-body outline-none focus:border-ring"
          />
          {error && <p role="alert" className="mt-2 text-body text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose}>Cancel</Button>
            <Button type="submit" disabled={!wanted || saving}>Rename</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Turn a quick chat into an ordinary session of a project. The session, its
 * tabs and its history stay; what changes is where it runs and where it is
 * listed. Its agents are stopped and resume in the project when next opened.
 */
function MoveToProjectDialog({ session, onClose }: { session: SessionEntry; onClose: () => void }) {
  const projects = useSessionStore().projects.filter((project) => !project.archived);
  const [target, setTarget] = useState<string | null>(projects[0]?.path ?? null);
  /** A folder picked here that is not a project yet; moving adds it. */
  const home = useHome();
  const [picked, setPicked] = useState<string | null>(null);
  const [scratch, setScratch] = useState<QuickChatScratch | null>(null);
  const [moving, setMoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = session.tabs.some((tab) => tab.status === "in_progress" || tab.status === "waiting");

  useEffect(() => {
    let cancelled = false;
    api.quickChatScratch(session.id).then((found) => !cancelled && setScratch(found)).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session.id]);

  const pick = async () => {
    try {
      const dir = await openDialog({ directory: true, multiple: false, title: "Choose a project" });
      if (typeof dir === "string") {
        setPicked(dir);
        setTarget(dir);
      }
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  const move = async () => {
    if (!target || moving) return;
    setMoving(true);
    setError(null);
    try {
      await moveQuickChatToProject(session.id, target);
      onClose();
    } catch (e) {
      setError(errorMessage(e));
      setMoving(false);
    }
  };

  const choice = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body outline-none hover:bg-veil-strong focus-visible:ring-2 focus-visible:ring-ring/40";
  return (
    <Dialog open onOpenChange={(open) => !open && !moving && onClose()}>
      <DialogContent width="max-w-[30rem]" className="max-h-[calc(100vh-2rem)] overflow-y-auto" onEscapeKeyDown={(e) => e.stopPropagation()}>
        <DialogHeader>
          <DialogTitle className="text-heading font-semibold">Move to project</DialogTitle>
          <DialogDescription className="text-body text-muted-foreground">
            “{session.title}” becomes a session of the project, with its tabs and its history. It runs in the project’s folder from then on.
          </DialogDescription>
        </DialogHeader>
        <div role="radiogroup" aria-label="Project" className="max-h-56 overflow-y-auto rounded-lg bg-well p-1">
          {projects.map((project) => (
            <button
              key={project.path}
              type="button"
              role="radio"
              aria-checked={target === project.path}
              onClick={() => setTarget(project.path)}
              className={cn(choice, target === project.path && "bg-veil-strong text-foreground")}
            >
              {project.kind === "folder" ? <FolderOpen className="size-4 shrink-0" /> : <FolderGit2 className="size-4 shrink-0" />}
              <span className="min-w-0 flex-1 truncate">{project.name}</span>
              <span className="min-w-0 max-w-[55%] truncate font-mono text-support text-faint" title={project.path}>{homeShort(project.path, home)}</span>
            </button>
          ))}
          {picked && !projects.some((project) => project.path === picked) && (
            <button type="button" role="radio" aria-checked={target === picked} onClick={() => setTarget(picked)} className={cn(choice, target === picked && "bg-veil-strong text-foreground")}>
              <FolderOpen className="size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate font-mono text-code" title={picked}>{homeShort(picked, home)}</span>
              <span className="shrink-0 text-support text-faint">added as a project</span>
            </button>
          )}
          {projects.length === 0 && !picked && <p className="px-2 py-1.5 text-support text-muted-foreground">No projects yet. Add one to move this chat into it.</p>}
        </div>
        <Button variant="ghost" size="sm" className="mt-2" onClick={() => void pick()} disabled={moving}>
          <FolderOpen /> Add a project…
        </Button>
        {running && <p role="status" className="mt-3 text-body text-warning">An agent is working in this chat. Moving stops it; it resumes the same conversation in the project when you open the tab.</p>}
        {!running && session.tabs.length > 0 && (
          <p className="mt-3 text-support text-muted-foreground">
            Its agents restart in the project and resume the same conversation. If an agent cannot resume there, the history stays in the tab and “Continue in a new session…” carries it on.
          </p>
        )}
        {scratch && scratch.files > 0 && (
          <p className="mt-2 text-support text-muted-foreground" data-testid="move-scratch-note">
            Its scratch folder holds {scratch.files}{scratch.more ? " or more" : ""} file{scratch.files === 1 && !scratch.more ? "" : "s"}. {scratch.files === 1 && !scratch.more ? "It stays" : "They stay"} in <span className="break-all font-mono">{scratch.path}</span> until the session is deleted; they are not copied into the project.
          </p>
        )}
        {error && <p role="alert" className="mt-3 text-body text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={moving}>Cancel</Button>
          <Button onClick={() => void move()} disabled={!target || moving}>
            {moving ? <><ProcessingMark tone="current" decorative className="size-4" />Moving…</> : "Move"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
