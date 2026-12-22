import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, EllipsisVertical, RefreshCw } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import type { OrganizationPlan } from "@/lib/api";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { Button } from "@/components/ui/button";
import { InlineError, SkeletonRows } from "@/components/ui/SurfaceState";
import {
  isInvitableEmail,
  isTransientMembersError,
  membersErrorMessage,
  organizationMembers,
  type AssignableRole,
  type IssuedInvite,
  type OrganizationMember,
  type OrganizationRoster,
  type PendingInvite,
} from "@/lib/organizationMembers";

import { readOrganizationRoster, mutateOrganizationRoster, useOrganizationRoster } from "@/lib/organizationRoster";
import { useFeatureFlag, featureFlags } from "@/lib/featureFlags";
import { MemberProfile } from "@/components/people/MemberProfile";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/components/ui/menu";
import { copyText } from "@/lib/clipboard";

const ROLE_LABEL: Record<string, string> = { owner: "Owner", admin: "Admin", member: "Member" };
const roleLabel = (role: string) => ROLE_LABEL[role] ?? role;
/** How long after a failed roster read the one automatic retry is made. */
const MEMBERS_RETRY_DELAY_MS = 400;
const selectClass = "h-7 rounded-md border border-hairline bg-background px-1.5 text-xs disabled:opacity-60";

interface OrganizationMembersProps {
  accountEmail: string;
  organizationId?: string;
  plan?: OrganizationPlan;
  /** The account's context revision; a change reloads the roster. */
  contextRevision: string;
}
export function OrganizationMembers(props: OrganizationMembersProps) {
  const profiles = useFeatureFlag(featureFlags.teamRoster, props.organizationId);
  const privacy = useDataPrivacy();
  const plan = privacy.ready && !privacy.enabled ? props.plan : undefined;
  // A rollout kill unmounts open profiles, action menus and pending UI callbacks.
  return <OrganizationMembersContent key={profiles ? "profiles" : "legacy"} {...props} plan={plan} profiles={profiles} />;
}
function OrganizationMembersContent({ accountEmail, contextRevision, organizationId, profiles, plan }: OrganizationMembersProps & { profiles: boolean }) {
  const cached = useOrganizationRoster(organizationId, profiles);
  const [localRoster, setLocalRoster] = useState<OrganizationRoster | null>(null);
  const { error: rosterError, loading: rosterLoading } = cached;
  const roster = profiles ? cached.roster : localRoster;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<AssignableRole>("member");
  const [issued, setIssued] = useState<IssuedInvite | null>(null);
  const [copied, setCopied] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  // Drops results that land after the account or organization changed.
  const contextEpoch = useRef(0);
  // Orders roster reads so an older list never overwrites a newer one.
  const loadSeq = useRef(0);

  // A reload after a refused action keeps the refusal on screen.
  const load = useCallback(async (keepError = false, refresh = true) => {
    const current = ++loadSeq.current;
    const context = contextEpoch.current;
    const fresh = () => current === loadSeq.current && context === contextEpoch.current;
    setLoading(true);
    const read = (freshRead: boolean) => profiles
      ? readOrganizationRoster(organizationId, { active: true, contextRevision, fresh: freshRead })
      : organizationMembers.list();
    try {
      let next: OrganizationRoster;
      try {
        next = await read(refresh);
      } catch (failure) {
        // The first read after Settings opens often races the account
        // session's own refresh. Ask once more, shortly after, before saying
        // the service could not be reached; a refusal with a reason is not retried.
        if (!isTransientMembersError(failure) || !fresh()) throw failure;
        await new Promise((resolve) => setTimeout(resolve, MEMBERS_RETRY_DELAY_MS));
        if (!fresh()) return;
        next = await read(true);
      }
      if (fresh()) {
        if (!profiles) setLocalRoster(next);
        if (!keepError) setError(null);
      }
    } catch (failure) {
      if (fresh()) setError(membersErrorMessage(failure));
    } finally {
      if (fresh()) setLoading(false);
    }
  }, [organizationId, contextRevision, profiles]);

  useEffect(() => {
    setLocalRoster(null);
    setIssued(null);
    setConfirmRemove(null);
    setBusy(null);
    setError(null);
    void load(false, false);
    return () => {
      contextEpoch.current += 1;
    };
  }, [contextRevision, load]);

  const mutate = async (key: string, run: (revision: string) => Promise<OrganizationRoster>) => {
    if (!roster || busy) return null;
    const current = contextEpoch.current;
    setBusy(key);
    setError(null);
    try {
      const next = await (profiles
        ? mutateOrganizationRoster(organizationId, contextRevision, () => run(roster.contextRevision))
        : run(roster.contextRevision));
      if (current !== contextEpoch.current) return null;
      // Newer than any list read still in flight; retire those reads.
      loadSeq.current += 1;
      setLoading(false);
      if (!profiles) setLocalRoster(next);
      return next;
    } catch (failure) {
      if (current !== contextEpoch.current) return null;
      setError(membersErrorMessage(failure));
      // The server is authoritative; re-read so the list shows what it holds.
      void load(true, !profiles);
      return null;
    } finally {
      if (current === contextEpoch.current) setBusy(null);
    }
  };

  const invite = async (address: string, inviteRole: AssignableRole) => {
    const next = await mutate(`invite:${address}`, (revision) => organizationMembers.invite(address, inviteRole, revision));
    // A deduplicated resend leaves the earlier link valid, so keep showing it.
    if (next?.invite?.deduplicated && issued?.email === address) return;
    if (next?.invite) {
      setIssued(next.invite);
      setCopied(false);
      if (address === email.trim()) setEmail("");
    }
  };

  const shownError = error ?? (rosterError ? membersErrorMessage(rosterError) : null);
  if (!roster) {
    return (
      <div className="rounded-lg border border-hairline p-3">
        <div className="text-sm font-medium">Members</div>
        {loading || rosterLoading ? (
          <div role="status" className="mt-2">
            <span className="sr-only">Loading members…</span>
            <SkeletonRows rows={3} avatar />
          </div>
        ) : (
          <InlineError className="mt-2" retry={{ label: "Retry", onAction: () => void load() }}>{shownError}</InlineError>
        )}
      </div>
    );
  }

  const self = accountEmail.trim().toLowerCase();
  const manage = roster.canManageMembers;
  const canInvite = manage && roster.canInvite !== false;
  const trimmed = email.trim();
  const emailInvalid = trimmed.length > 0 && !isInvitableEmail(trimmed);
  const alreadyMember = roster.members.some((member) => member.email.toLowerCase() === trimmed.toLowerCase());

  const now = Date.now();
  const pendingSeats = roster.pendingInvites.filter((invite) =>
    invite.status === "pending" && (invite.expiresAt === undefined || invite.expiresAt > now),
  ).length;
  return (
    <div className="rounded-lg border border-hairline p-3">
      <div className="flex items-center justify-between">
        <div className="text-sm font-medium">Members</div>
        <Button variant="ghost" size="icon-xs" aria-label="Refresh members" disabled={loading || rosterLoading} onClick={() => void load()}>
          {loading ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />}
        </Button>
      </div>
      {plan?.plan === "teams" && (
        <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">
          <p>{plan.memberLimit === null
            ? `${plan.seatsUsed} seats used on Teams`
            : `${plan.seatsUsed} of ${plan.memberLimit} seats used on Teams`}</p>
          {pendingSeats > 0 && <p>{pendingSeats === 1
            ? "1 pending invite takes a seat when accepted"
            : `${pendingSeats} pending invites take seats when accepted`}</p>}
        </div>
      )}
      {!manage && (
        <p className="mt-1 text-2xs text-muted-foreground">Only owners and admins can invite or manage members.</p>
      )}

      <ul aria-label="Organization members" className="mt-2 flex flex-col divide-y divide-hairline">
        {roster.members.map((member) => (
          <MemberRow
            key={member.userId}
            member={member}
            profiles={profiles}
            isSelf={member.email.toLowerCase() === self}
            manage={manage}
            busy={busy}
            confirming={confirmRemove === member.userId}
            onRole={(next) => mutate(`role:${member.userId}`, (revision) => organizationMembers.updateRole(member.userId, next, revision)).then((roster) => roster !== null)}
            onRemove={() => setConfirmRemove(member.userId)}
            onCancelRemove={() => setConfirmRemove(null)}
            onConfirmRemove={() =>
              void mutate(`remove:${member.userId}`, (revision) => organizationMembers.remove(member.userId, revision)).then(() => setConfirmRemove(null))
            }
          />
        ))}
      </ul>

      {roster.pendingInvites.length > 0 && (
        <>
          <div className="mt-3 text-xs font-medium text-muted-foreground">Pending invitations</div>
          <ul aria-label="Pending invitations" className="mt-1 flex flex-col divide-y divide-hairline">
            {roster.pendingInvites.map((pending) => (
              <InviteRow
                key={pending.email}
                invite={pending}
                manage={manage}
                canResend={canInvite}
                busy={busy}
                onResend={() => void invite(pending.email, pending.role === "admin" ? "admin" : "member")}
                onRevoke={() =>
                  void mutate(`revoke:${pending.email}`, (revision) => organizationMembers.revokeInvite(pending.email, revision)).then((next) => {
                    // The revoked link no longer works; stop offering it.
                    if (next) setIssued((shown) => (shown?.email === pending.email ? null : shown));
                  })
                }
              />
            ))}
          </ul>
        </>
      )}

      {manage && !canInvite && (
        <p className="mt-3 text-2xs text-muted-foreground">This organization cannot invite members.</p>
      )}
      {canInvite && (
        <form
          className="mt-3 flex flex-col gap-1.5"
          onSubmit={(event) => {
            event.preventDefault();
            if (trimmed && !emailInvalid && !alreadyMember) void invite(trimmed, role);
          }}
        >
          <div className="text-xs font-medium text-muted-foreground">Invite by email</div>
          <div className="flex gap-2">
            <input
              aria-label="Invite email"
              type="email"
              placeholder="teammate@example.com"
              className="h-8 min-w-0 flex-1 rounded-md border border-hairline bg-background px-2 text-xs"
              value={email}
              maxLength={320}
              disabled={Boolean(busy)}
              onChange={(event) => setEmail(event.target.value)}
            />
            <select
              aria-label="Invite role"
              className={`${selectClass} h-8`}
              value={role}
              disabled={Boolean(busy)}
              onChange={(event) => setRole(event.target.value === "admin" ? "admin" : "member")}
            >
              <option value="member">Member</option>
              <option value="admin">Admin</option>
            </select>
            <Button size="sm" className="h-8" type="submit" disabled={Boolean(busy) || !trimmed || emailInvalid || alreadyMember}>
              {busy?.startsWith("invite:") ? <ProcessingMark size="icon" tone="current" decorative /> : "Invite"}
            </Button>
          </div>
          {emailInvalid && <p className="text-2xs text-destructive">Enter a valid email address.</p>}
          {alreadyMember && <p className="text-2xs text-muted-foreground">That person is already a member.</p>}
          <p className="text-2xs leading-relaxed text-faint">
            Invitees get no access to workspaces or compute until they accept. Admins can invite, change roles, and remove members.
          </p>
        </form>
      )}

      {issued && <IssuedNotice invite={issued} copied={copied} onCopied={() => setCopied(true)} />}
      {shownError && <p className="mt-2 text-xs text-destructive">{shownError}</p>}
    </div>
  );
}

function MemberRow({
  member,
  profiles,
  isSelf,
  manage,
  busy,
  confirming,
  onRole,
  onRemove,
  onCancelRemove,
  onConfirmRemove,
}: {
  member: OrganizationMember;
  profiles: boolean;
  isSelf: boolean;
  manage: boolean;
  busy: string | null;
  confirming: boolean;
  /** Resolves true when the server took the change. */
  onRole: (role: AssignableRole) => Promise<boolean>;
  onRemove: () => void;
  onCancelRemove: () => void;
  onConfirmRemove: () => void;
}) {
  const name = member.displayName ?? member.email;
  const [profileOpen, setProfileOpen] = useState(false);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  useEffect(() => {
    if (!copyNotice) return;
    const timer = setTimeout(() => setCopyNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [copyNotice]);
  const copyInfo = async () => {
    try {
      await copyText(`Name: ${name}\nEmail: ${member.email}\nUser ID: ${member.userId}`);
      setCopyNotice("User info copied.");
    } catch { setCopyNotice("Could not copy user info. Try again."); }
  };
  // The role being saved, shown while the request runs. Whatever the outcome
  // the select then shows the server's value again: a refused change (no
  // permission, a plan that does not allow it, an error) must not leave the
  // role that was asked for beside the error. The select is remounted after a
  // refusal, so the control itself cannot keep the refused choice either.
  const [saving, setSaving] = useState<AssignableRole | null>(null);
  const [refusals, setRefusals] = useState(0);
  const changeRole = (next: AssignableRole) => {
    if (next === member.role) return;
    setSaving(next);
    void onRole(next)
      .then((taken) => {
        if (!taken) setRefusals((count) => count + 1);
      })
      .catch(() => setRefusals((count) => count + 1))
      .finally(() => setSaving(null));
  };
  // The owner is immutable here and nobody edits themselves; the server
  // enforces both, so the controls only mirror it.
  const editable = manage && !isSelf && member.role !== "owner";
  const rowBusy = busy === `role:${member.userId}` || busy === `remove:${member.userId}`;
  return (
    <li className="py-2" aria-label={member.email}>
      <div className="flex items-center gap-2">
        {profiles && <MemberProfile member={member} className="size-7" open={profileOpen} onOpenChange={setProfileOpen} />}
        <div className="min-w-0 flex-1">
          <div className="truncate text-xs font-medium">
            {name}
            {isSelf && <span className="ml-1 font-normal text-faint">(you)</span>}
          </div>
          {member.displayName && <div className="truncate text-2xs text-muted-foreground">{member.email}</div>}
        </div>
        {rowBusy && <ProcessingMark decorative className="size-3.5 text-muted-foreground" />}
        {editable ? (
          <>
            <select
              aria-label={`Role for ${member.email}`}
              className={selectClass}
              key={refusals}
              value={saving ?? member.role}
              disabled={Boolean(busy)}
              onChange={(event) => changeRole(event.target.value === "admin" ? "admin" : "member")}
            >
              <option value="member">Member</option>
              <option value="admin">Admin</option>
            </select>
            <Button variant="ghost" size="xs" disabled={Boolean(busy)} onClick={onRemove} aria-label={`Remove ${member.email}`}>
              Remove
            </Button>
          </>
        ) : (
          <span className="text-2xs text-muted-foreground">{roleLabel(member.role)}</span>
        )}
        {profiles && <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-xs" aria-label={`Actions for ${name}`}><EllipsisVertical /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent onCloseAutoFocus={(event) => { if (profileOpen) event.preventDefault(); }}>
            <DropdownMenuItem onSelect={() => setProfileOpen(true)}>View profile</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void copyInfo()}>Copy user info</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>}
      </div>
      {copyNotice && <div role="status" className="fixed bottom-4 right-4 z-(--z-menu) rounded-lg bg-popover px-4 py-3 text-xs shadow-surface hairline">{copyNotice}</div>}
      {confirming && (
        <div className="mt-2 rounded-md border border-destructive/25 bg-destructive/5 p-2">
          <p className="text-2xs leading-relaxed text-muted-foreground">
            {name} loses access to this organization immediately, including any open cloud workspace connections.
          </p>
          <div className="mt-2 flex gap-2">
            <Button variant="destructive" size="xs" disabled={Boolean(busy)} onClick={onConfirmRemove}>
              Confirm removal
            </Button>
            <Button variant="ghost" size="xs" disabled={Boolean(busy)} onClick={onCancelRemove}>
              Cancel
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}

function InviteRow({
  invite,
  manage,
  canResend,
  busy,
  onResend,
  onRevoke,
}: {
  invite: PendingInvite;
  manage: boolean;
  canResend: boolean;
  busy: string | null;
  onResend: () => void;
  onRevoke: () => void;
}) {
  const expired = invite.status === "expired";
  return (
    <li className="flex items-center gap-2 py-2" aria-label={invite.email}>
      <div className="min-w-0 flex-1">
        <div className="truncate text-xs">{invite.email}</div>
        <div className="text-2xs text-muted-foreground">
          {roleLabel(invite.role)} · {expired ? "Expired" : "Pending"}
          {!expired && invite.expiresAt ? ` until ${new Date(invite.expiresAt).toLocaleDateString()}` : ""}
        </div>
      </div>
      {manage && (
        <>
          {canResend && (
            <Button variant="ghost" size="xs" disabled={Boolean(busy)} onClick={onResend} aria-label={`Resend invite to ${invite.email}`}>
              {busy === `invite:${invite.email}` ? <ProcessingMark size="icon" tone="current" decorative /> : "Resend"}
            </Button>
          )}
          <Button variant="ghost" size="xs" disabled={Boolean(busy)} onClick={onRevoke} aria-label={`Revoke invite to ${invite.email}`}>
            {busy === `revoke:${invite.email}` ? <ProcessingMark size="icon" tone="current" decorative /> : "Revoke"}
          </Button>
        </>
      )}
    </li>
  );
}

function IssuedNotice({ invite, copied, onCopied }: { invite: IssuedInvite; copied: boolean; onCopied: () => void }) {
  if (invite.deduplicated) {
    return (
      <p className="mt-2 text-2xs text-muted-foreground">
        An invite to {invite.email} was sent moments ago, so no new email went out. Resend after a minute if it did not arrive.
      </p>
    );
  }
  return (
    <div className="mt-2 rounded-md bg-well p-2 text-2xs" role="status">
      <p className="text-muted-foreground">
        {invite.emailSent
          ? `Invite emailed to ${invite.email}.`
          : `The email to ${invite.email} could not be sent. Share this link with them directly.`}
      </p>
      {invite.inviteUrl && (
        <div className="mt-1.5 flex items-center gap-1.5">
          <code className="min-w-0 flex-1 truncate font-mono text-2xs">{invite.inviteUrl}</code>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Copy invite link"
            onClick={() => void copyText(invite.inviteUrl!).then(onCopied, () => {})}
          >
            {copied ? <Check /> : <Copy />}
          </Button>
        </div>
      )}
    </div>
  );
}
