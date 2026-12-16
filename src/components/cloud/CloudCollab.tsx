import { useCallback, useEffect, useReducer, useState } from "react";
import { CloudAccessRequest, type AccessRequestTarget } from "./CloudAccessRequest";
import { Keyboard, Lock, StickyNote, Trash2, Users, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import type { WorkspaceRpcClient, WorkspaceYou } from "@terminalx/portable/workspace";
import { leaseHeldBy, leaseLive, type TabLease } from "@terminalx/portable/workspaceCollab";
import { Button } from "@/components/ui/button";
import { InlineError } from "@/components/ui/SurfaceState";
import { ACCESS_REMOVED_TITLE, type SessionLock, acquireLease, canDrive, loadNotes, postNote, releaseLease, setNotesOpen, sharingKnown, takeOverLease, useCollab } from "@/lib/cloudCollab";
import { initials, usePeople } from "@/lib/cloudPeople";
import { cn } from "@/lib/cn";
import { usePromptTextProps } from "@/lib/autocorrect";
import { LinkedText } from "@/components/chat/LinkedText";

import { useFeatureFlag, featureFlags } from "@/lib/featureFlags";
import { SessionNudge, type NudgeSession } from "@/components/people/SessionNudge";
import { MemberProfile, memberName } from "@/components/people/MemberProfile";
import { readOrganizationRoster, useOrganizationRoster } from "@/lib/organizationRoster";
import { cloudKeyOrgId } from "@/lib/multiOrg";

const ROLE_BADGE: Record<string, string> = { manager: "Admin", driver: "Driver", viewer: "Viewer", none: "No access" };

function codeOf(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) return String((error as { code: unknown }).code);
  return error instanceof Error ? error.message : String(error);
}

/** The current time, re-rendered once `until` passes (a lease expiring). */
export function useNowUntil(until: number | null | undefined): number {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const now = Date.now();
  useEffect(() => {
    if (!until || until <= Date.now()) return;
    const timer = setTimeout(tick, Math.min(until - Date.now() + 5, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [until]);
  return now;
}

/** At most this many chips in the workspace participants bar; the rest are counted. */
const PARTICIPANT_CHIPS = 3;

/** Who else is in the workspace, what they look at, and whether they are typing. */
export function ParticipantsBar({ collabKey, you, tabLabel }: { collabKey: string; you: WorkspaceYou | null; tabLabel: (tabId: string) => string | null }) {
  const collab = useCollab(collabKey);
  // A cloud workspace's organization; a machine's view (`machine:…`) has none.
  const orgId = cloudKeyOrgId(collabKey) ?? undefined;
  const profiles = useFeatureFlag(featureFlags.teamRoster, orgId);
  const fallbackName = usePeople(!profiles);
  const { roster } = useOrganizationRoster(orgId, profiles);
  useEffect(() => { if (profiles && orgId) void readOrganizationRoster(orgId).catch(() => {}); }, [orgId, profiles]);
  const memberOf = (userId: string) => roster?.members.find((member) => member.userId === userId) ?? { userId, displayName: fallbackName(userId), email: "", role: "" };
  const nameOf = (userId: string) => memberName(memberOf(userId));
  if (!collab.available || !collab.participants.length) return null;
  const describe = (person: (typeof collab.participants)[number]) => {
    const self = person.userId === you?.userId;
    const name = self ? "You" : nameOf(person.userId);
    const where = person.tabId ? tabLabel(person.tabId) : null;
    return `${name} · ${ROLE_BADGE[person.role] ?? person.role}${person.canApprove ? " · can approve" : ""}${person.surfaces > 1 ? ` · ${person.surfaces} windows` : ""}${where ? ` · on ${where}` : ""}`;
  };
  const visible = collab.participants.slice(0, PARTICIPANT_CHIPS);
  const overflow = collab.participants.slice(PARTICIPANT_CHIPS);
  return (
    <div className="flex min-w-0 items-center gap-1.5" data-testid="cloud-participants" aria-label="People in this workspace">
      <Users className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      {visible.map((person) => {
        const self = person.userId === you?.userId;
        const name = self ? "You" : nameOf(person.userId);
        const where = person.tabId ? tabLabel(person.tabId) : null;
        const typing = person.activity === "typing";
        return (
          <span
            key={person.userId}
            className="inline-flex items-center gap-1 rounded-full border border-hairline py-0.5 pl-0.5 pr-2 text-2xs"
            data-testid="cloud-participant"
            title={describe(person)}
          >
            {profiles ? <MemberProfile member={memberOf(person.userId)} online className={cn("size-5 text-3xs", typing && "ring-1 ring-accent")} /> : (
              <span className={cn("flex size-5 items-center justify-center rounded-full bg-well text-3xs font-medium", typing && "ring-1 ring-accent")}>{initials(nameOf(person.userId))}</span>
            )}
            <span className="max-w-24 truncate">{name}</span>
            <span className="rounded bg-well px-1 text-2xs text-muted-foreground">{ROLE_BADGE[person.role] ?? person.role}</span>
            {person.surfaces > 1 && <span className="text-faint">×{person.surfaces}</span>}
            {where && <span className="max-w-28 truncate text-muted-foreground">on {where}</span>}
            {typing && (
              <span className="inline-flex items-center gap-0.5 text-accent" data-testid="cloud-participant-typing">
                <Keyboard className="size-3" /> typing
              </span>
            )}
          </span>
        );
      })}
      {overflow.length > 0 && (
        <span
          className="inline-flex h-5 shrink-0 items-center rounded-full border border-hairline bg-well px-1.5 text-2xs tabular-nums text-muted-foreground"
          data-testid="cloud-participants-overflow"
          title={overflow.map(describe).join("\n")}
          aria-label={`${overflow.length} more ${overflow.length === 1 ? "person" : "people"} in this workspace`}
        >
          +{overflow.length}
        </span>
      )}
    </div>
  );
}

/** At most this many faces in a session header; the rest are counted. */
const HEADER_FACES = 3;

/**
 * Who else is in a shared workspace, compact enough for a session header:
 * initials (ringed while typing), with the details in the tooltip.
 */
export function PresenceAvatars({ collabKey, you, tabLabel, nudgeSession }: { collabKey: string; you: WorkspaceYou | null; tabLabel?: (tabId: string) => string | null; nudgeSession?: NudgeSession }) {
  const collab = useCollab(collabKey);
  // A cloud workspace's organization; a machine's view (`machine:…`) has none.
  const orgId = cloudKeyOrgId(collabKey) ?? undefined;
  const profiles = useFeatureFlag(featureFlags.teamRoster, orgId);
  const fallbackName = usePeople(!profiles);
  const { roster } = useOrganizationRoster(orgId, profiles);
  useEffect(() => { if (profiles && orgId) void readOrganizationRoster(orgId).catch(() => {}); }, [orgId, profiles]);
  const memberOf = (userId: string) => roster?.members.find((member) => member.userId === userId) ?? { userId, displayName: fallbackName(userId), email: "", role: "" };
  const nameOf = (userId: string) => memberName(memberOf(userId));
  const others = collab.participants.filter((person) => person.userId !== you?.userId);
  if (!collab.available || !others.length) return null;
  const shown = others.slice(0, HEADER_FACES);
  const describe = (person: (typeof others)[number]) => {
    const where = person.tabId && tabLabel ? tabLabel(person.tabId) : null;
    return `${nameOf(person.userId)} · ${ROLE_BADGE[person.role] ?? person.role}${person.activity === "typing" ? " · typing" : ""}${where ? ` · on ${where}` : ""}`;
  };
  return (
    <span className="ml-1 flex shrink-0 items-center -space-x-0.5" data-testid="session-presence" aria-label={`Also here: ${others.map((person) => nameOf(person.userId)).join(", ")}`}>
      {shown.map((person) => (
        profiles || nudgeSession ? <MemberProfile
          key={person.userId}
          member={memberOf(person.userId)}
          online
          extra={nudgeSession && <SessionNudge session={nudgeSession} userId={person.userId} />}
          className={cn("size-5 text-3xs ring-2 ring-chrome", person.activity === "typing" && "ring-accent")}
          title={describe(person)}
          data-testid="session-presence-person"
        /> : (
          <span key={person.userId} className={cn("flex size-5 items-center justify-center rounded-full bg-veil-strong text-3xs font-medium text-foreground ring-2 ring-chrome", person.activity === "typing" && "ring-accent")} title={describe(person)} data-testid="session-presence-person">
            {initials(nameOf(person.userId))}
          </span>
        )
      ))}
      {others.length > shown.length && (
        <span className="flex h-5 items-center rounded-full bg-veil-strong px-1 text-3xs tabular-nums text-muted-foreground ring-2 ring-chrome" title={others.slice(HEADER_FACES).map(describe).join("\n")}>
          +{others.length - shown.length}
        </span>
      )}
    </span>
  );
}

/**
 * The one role chip of a cloud workspace: what this person may do there.
 * "View only" (a viewer), "Driver", or "Not shared"; nothing for a manager,
 * whose access needs no caveat. The connection chip beside it says only
 * whether the workspace is live, so the two never contradict each other.
 * With sharing unknown (an older server or runtime) the attachment decides:
 * `viewOnly` marks a connection that may only read.
 */
export function AccessChip({ you, viewOnly = false, className }: { you: WorkspaceYou | null; viewOnly?: boolean; className?: string }) {
  const role = sharingKnown(you) ? you.role : viewOnly ? "viewer" : null;
  if (!role || role === "manager") return null;
  const title =
    role === "viewer"
      ? sharingKnown(you)
        ? "Shared with you as a viewer: you can read it; ask an admin for driver access to send or type."
        : "View only: this attachment can read the workspace, but not send, type or change anything in it."
      : role === "driver"
        ? you?.canApprove
          ? "Shared with you as a driver: you can send to agents, type in terminals, and approve permission requests."
          : "Shared with you as a driver: you can send to agents. Someone else approves permission requests, and typing in terminals needs that right too."
        : "Not shared with you: ask an organization admin or its creator to share it.";
  return (
    <span
      className={cn("flex shrink-0 items-center gap-1 rounded-sm border border-hairline bg-veil-raised px-1 text-2xs text-muted-foreground", className)}
      title={title}
      data-testid="cloud-access-chip"
      data-role={role}
    >
      {role !== "driver" && <Lock className="size-2.5" aria-hidden />}
      {role === "viewer" ? "View only" : role === "driver" ? "Driver" : "Not shared"}
    </span>
  );
}

/**
 * A sidebar row's sharing state (saas contract §21.2, from the workspace
 * list): the lock chip for a viewer or someone it is not shared with, else
 * how many people it is shared with. Nothing on an older server.
 */
export function ShareBadge({ you, sharedWith, className }: { you?: { role: WorkspaceYou["role"]; canApprove: boolean } | null; sharedWith?: number | null; className?: string }) {
  if (!you) return null;
  // Rows mark only what limits this person; a driver's row shows the share count like a manager's.
  if (you.role === "viewer" || you.role === "none") return <AccessChip you={{ userId: "", ...you }} className={className} />;
  if (!sharedWith) return null;
  return (
    <span
      className={cn("flex shrink-0 items-center gap-0.5 text-2xs tabular-nums text-faint", className)}
      title={`Shared with ${sharedWith} ${sharedWith === 1 ? "person" : "people"}`}
      data-testid="cloud-share-badge"
    >
      <Users className="size-2.5" aria-hidden />
      {sharedWith}
    </span>
  );
}

const LOCK_COPY: Record<SessionLock, { title: string; body: string }> = {
  removed: {
    title: ACCESS_REMOVED_TITLE,
    body: "It is no longer shared with you, or it was made private or deleted. Ask an organization admin or its creator if you still need it.",
  },
  "not-shared": {
    title: "This workspace has not been shared with you",
    body: "You can see that it exists, but not its agent tabs, terminals or files. Ask an organization admin or its creator to share it with you.",
  },
  checking: {
    title: "Checking access…",
    body: "The workspace list says this is shared with you. Waiting for the workspace to confirm it; this usually takes a few seconds.",
  },
  pending: {
    title: "This workspace has not been shared with you yet",
    body: "The workspace list says it is shared with you, but the workspace itself has not confirmed it. It opens here as soon as it does; if it does not, ask an organization admin to share it again.",
  },
  deleted: {
    title: "This cloud workspace was deleted",
    body: "Its machine, files and saved conversations are gone, and any previews that were open ended with it.",
  },
};

const TEST_IDS: Record<SessionLock, string> = {
  removed: "cloud-access-removed",
  "not-shared": "cloud-not-shared",
  checking: "cloud-access-checking",
  pending: "cloud-access-checking",
  deleted: "cloud-workspace-deleted",
};

/**
 * The lock pane: what someone sees instead of a workspace's content when it
 * is not shared with them (`not-shared`), when their access ended
 * (`removed`), or while the list and the runtime disagree about a new share
 * (`checking`, then `pending`), and in place of a session whose workspace was
 * deleted (`deleted`). With `onBack` it replaces a whole session, so it
 * offers the way out.
 */
export function NotSharedNotice({ kind = "not-shared", onBack, onOverview, onRecheck, requestTarget }: {
  kind?: SessionLock;
  onBack?: () => void;
  onOverview?: () => void;
  onRecheck?: () => void;
  requestTarget?: AccessRequestTarget;
} = {}) {
  const copy = LOCK_COPY[kind];
  const fallback = (
    <div
      className="flex flex-1 flex-col items-center justify-center gap-1 p-6 text-center text-xs text-muted-foreground"
      data-testid={TEST_IDS[kind]}
      data-kind={kind}
      role="status"
    >
      {kind === "checking" ? <ProcessingMark tone="current" decorative className="size-4" /> : kind === "deleted" ? <Trash2 className="size-4" /> : <Lock className="size-4" />}
      <p className="text-sm text-foreground">{copy.title}</p>
      <p className="max-w-md">{copy.body}</p>
      {(onBack || onRecheck) && (
        <div className="mt-2 flex items-center gap-2">
          {onBack && (
            <Button size="sm" variant="outline" onClick={onBack}>
              Back
            </Button>
          )}
          {onRecheck && kind !== "checking" && kind !== "deleted" && (
            <Button size="sm" variant="ghost" onClick={onRecheck}>
              Check again
            </Button>
          )}
        </div>
      )}
    </div>
  );
  return kind === "not-shared" && requestTarget
    ? <CloudAccessRequest target={requestTarget} fallback={fallback} onBack={onOverview ?? onBack} onRecheck={onRecheck} />
    : fallback;
}

/** Who drives an agent tab, and the controls to take, release or take over the wheel. */
export function LeaseBar({
  collabKey,
  client,
  tabId,
  lease,
  turnRunning,
  you,
  notesOpen,
  onToggleNotes,
  noteCount,
  unreadNotes = 0,
}: {
  collabKey: string;
  client: WorkspaceRpcClient;
  tabId: string;
  lease: TabLease | null;
  /** The runtime keeps a lease while its turn runs, past `expiresAt`. */
  turnRunning: boolean;
  you: WorkspaceYou | null;
  notesOpen: boolean;
  onToggleNotes: () => void;
  noteCount: number;
  /** Notes from other people that arrived since the drawer was last open. */
  unreadNotes?: number;
}) {
  const nameOf = usePeople();
  const now = useNowUntil(lease?.expiresAt);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = leaseLive(lease, now) || (lease && turnRunning) ? lease : null;
  const mine = !!live && live.holderId === you?.userId;
  const driver = canDrive(you);

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      const held = leaseHeldBy(e);
      const code = codeOf(e);
      setError(
        held
          ? `${nameOf(held.holderId)} is driving this tab.`
          : code === "lease_cooldown"
            ? "You drove this tab moments ago; others get the first chance. Try again in two minutes."
            : `Could not change who drives this tab (${code}).`,
      );
    } finally {
      setBusy(false);
    }
  };

  let text: string;
  if (mine) text = "You are driving";
  else if (live) text = `Driving: ${nameOf(live.holderId)}`;
  else text = "No one is driving";

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-hairline px-3 py-1 text-xs" data-testid="cloud-agent-lease">
      <span className={cn(live && !mine ? "text-foreground" : "text-muted-foreground")} data-testid="cloud-agent-driver">
        {text}
      </span>
      {driver && !live && (
        <Button size="xs" variant="outline" disabled={busy} onClick={() => void run(() => acquireLease(collabKey, client, tabId))}>
          Take the wheel
        </Button>
      )}
      {mine && (
        <Button size="xs" variant="ghost" disabled={busy} onClick={() => void run(() => releaseLease(collabKey, client, tabId))}>
          Release
        </Button>
      )}
      {live && !mine && you?.role === "manager" && (
        <Button size="xs" variant="outline" disabled={busy} onClick={() => void run(() => takeOverLease(collabKey, client, tabId))}>
          Take over
        </Button>
      )}
      {error && <span role="alert" className="text-destructive">{error}</span>}
      <Button
        size="xs"
        variant={notesOpen ? "secondary" : "ghost"}
        className="ml-auto"
        aria-pressed={notesOpen}
        aria-label={unreadNotes > 0 && !notesOpen ? `Notes, ${unreadNotes} unread` : "Notes"}
        onClick={onToggleNotes}
      >
        <StickyNote className="size-3" /> Notes{noteCount ? ` (${noteCount})` : ""}
        {unreadNotes > 0 && !notesOpen && (
          <span className="flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-accent px-1 text-3xs font-medium leading-none text-accent-foreground" data-testid="cloud-notes-unread" aria-hidden>
            {unreadNotes > 9 ? "9+" : unreadNotes}
          </span>
        )}
      </Button>
    </div>
  );
}

/**
 * Notes between the people on a workspace, per agent tab. Kept apart from
 * the agent's conversation: a note never reaches the agent.
 */
export function NotesPanel({ collabKey, client, tabId, onClose }: { collabKey: string; client: WorkspaceRpcClient; tabId: string; onClose: () => void }) {
  const collab = useCollab(collabKey);
  const nameOf = usePeople();
  const tabNotes = collab.notes[tabId];
  const [text, setText] = useState("");
  const textProps = usePromptTextProps();
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchNotes = useCallback(() => {
    setLoadError(null);
    return loadNotes(collabKey, client, tabId).catch((e: unknown) => {
      setLoadError(`Could not load notes (${codeOf(e)}).`);
    });
  }, [collabKey, client, tabId]);

  useEffect(() => {
    void fetchNotes();
  }, [fetchNotes]);
  // While the drawer is open its notes are read as they arrive.
  useEffect(() => {
    setNotesOpen(collabKey, tabId, true);
    return () => setNotesOpen(collabKey, tabId, false);
  }, [collabKey, tabId]);

  const post = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await postNote(collabKey, client, tabId, text);
      setText("");
    } catch (e) {
      setError(`The note was not posted (${codeOf(e)}).`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="flex min-h-0 w-72 max-w-[45%] min-w-52 shrink-0 flex-col border-l border-hairline bg-well" data-testid="cloud-agent-notes" aria-label="Notes for teammates">
      <div className="flex min-w-0 items-center gap-2 border-b border-hairline px-3 py-1.5 text-xs">
        <StickyNote className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="shrink-0 font-medium">Notes</span>
        <span className="min-w-0 truncate text-faint">for people, not the agent</span>
        <Button size="icon-xs" variant="ghost" className="ml-auto shrink-0" aria-label="Close notes" onClick={onClose}>
          <X />
        </Button>
      </div>
      <ol className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overscroll-contain px-3 py-2 text-xs">
        {!tabNotes?.loaded && !tabNotes?.notes.length && !loadError && <li className="text-muted-foreground">Loading notes…</li>}
        {loadError && (
          <li>
            <InlineError retry={{ label: "Retry", onAction: () => void fetchNotes() }}>
              {loadError}
            </InlineError>
          </li>
        )}
        {tabNotes?.loaded && !tabNotes.notes.length && !loadError && <li className="text-muted-foreground">No notes on this tab yet.</li>}
        {tabNotes?.notes.map((note) => (
          <li key={note.id} className="flex flex-col gap-0.5" data-testid="cloud-note">
            <span className="text-2xs text-muted-foreground">
              <span className="text-foreground">{note.authorId === collab.you?.userId ? "You" : nameOf(note.authorId)}</span> ·{" "}
              {new Date(note.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
            </span>
            <span className="whitespace-pre-wrap break-words"><LinkedText text={note.text} /></span>
          </li>
        ))}
      </ol>
      <form
        className="flex flex-col gap-1.5 border-t border-hairline p-2"
        onSubmit={(event) => {
          event.preventDefault();
          void post();
        }}
      >
        <textarea
          aria-label="Note for teammates"
          {...textProps}
          className="min-h-14 resize-none rounded-md border border-hairline bg-transparent px-2 py-1 text-xs outline-none placeholder:text-faint focus:border-ring focus:ring-2 focus:ring-inset focus:ring-ring/50 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
          placeholder="Add a note for teammates (not sent to the agent)"
          maxLength={4000}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              void post();
            }
          }}
        />
        {error && <span role="alert" className="text-xs text-destructive">{error}</span>}
        <Button size="xs" type="submit" disabled={busy || !text.trim()} className="self-end">
          Post note
        </Button>
      </form>
    </aside>
  );
}
