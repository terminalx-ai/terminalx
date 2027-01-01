import { useEffect, useState } from "react";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Rows, Section, StateWord } from "@/components/ui/page";
import { acceptInvite, declineInvite, fetchWelcome, inviteErrorMessage, openInvite, useInvites, type InviteWelcome, type MyInvite } from "@/lib/myInvites";
import { InviteOrgMark, possessive, welcomeLines } from "./InviteWelcome";

const DAY_MS = 86_400_000;

function ago(at: number, now = Date.now()): string {
  const days = Math.floor((now - at) / DAY_MS);
  if (days <= 0) return "today";
  return days === 1 ? "yesterday" : `${days} days ago`;
}

const dayMonth = (at: number) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/** "GitHub, Claude Code and the cloud computer are ready for you · Codex needs a login" (12.20). */
export function readinessSummary(welcome: InviteWelcome): string {
  const lines = welcomeLines(welcome);
  const name = (title: string) => (title === "Cloud computer" ? "the cloud computer" : title);
  const ready = lines.filter((line) => line.state === "ready").map((line) => name(line.title));
  const others = lines
    .filter((line) => line.state !== "ready")
    .map((line) => {
      const title = name(line.title);
      const said = line.state === "needs_login" ? "needs a login" : line.state === "building" ? "is building" : "isn’t set up";
      return `${title.charAt(0).toUpperCase()}${title.slice(1)} ${said}`;
    });
  const readyText = !ready.length ? "" : ready.length === 1 ? `${ready[0]} is ready for you` : `${ready.slice(0, -1).join(", ")} and ${ready.at(-1)} are ready for you`;
  return [readyText ? `${readyText.charAt(0).toUpperCase()}${readyText.slice(1)}` : "", ...others].filter(Boolean).join(" · ");
}

/**
 * Settings → Organizations → Invitations (12.20): every invitation addressed to
 * the person, kept until they answer it or it expires. Decide later on the
 * welcome card leaves one here.
 */
export function OrganizationInvitations() {
  const { enabled, invites, deferred } = useInvites();
  if (!enabled || !invites.length) return null;
  return (
    <Section title="Invitations" data-testid="organization-invitations" note="An invitation stays here until you answer it or it expires.">
      <Rows label="Invitations">
        {invites.map((invite) => (
          <InvitationRow key={invite.id} invite={invite} deferred={deferred.includes(invite.id)} />
        ))}
      </Rows>
    </Section>
  );
}

function InvitationRow({ invite, deferred }: { invite: MyInvite; deferred: boolean }) {
  const expired = invite.expired === true || invite.expiresAt <= Date.now();
  const [welcome, setWelcome] = useState<InviteWelcome | null>(null);
  const [busy, setBusy] = useState<"accept" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (expired) return;
    let live = true;
    fetchWelcome(invite.id).then(
      (answer) => live && setWelcome(answer),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [invite.id, expired]);

  const run = async (kind: "accept" | "decline") => {
    if (busy) return;
    setBusy(kind);
    setError(null);
    try {
      if (kind === "accept") await acceptInvite(invite.id);
      else await declineInvite(invite.id);
    } catch (failure) {
      setError(inviteErrorMessage(failure));
      setBusy(null);
    }
  };

  const name = invite.organizationName;
  const role = invite.role === "admin" ? "an admin" : "a member";
  const inviter = invite.invitedBy;
  const seatCovered = welcome?.seatCovered ?? invite.teamsPlan === true;

  if (expired) {
    const first = inviter?.split(/\s+/)[0];
    return (
      <li className="tx-row flex items-center gap-3 rounded-lg px-3 py-2.5" aria-label={`${name}, expired invitation`}>
        <span className="opacity-60"><InviteOrgMark name={name} size="sm" /></span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2.5 text-body">
            <span className="min-w-0 truncate text-muted-foreground" title={name}>{name}</span>
            <StateWord tone="neutral">Expired</StateWord>
          </div>
          <div className="text-support text-muted-foreground">
            {inviter ? `${inviter} invited you` : "You were invited"}
            {invite.createdAt ? ` on ${dayMonth(invite.createdAt)}` : ""}. {first ? `Ask ${first} for a new invitation.` : "Ask an admin for a new invitation."}
          </div>
          {error && <p role="alert" className="mt-1 text-body text-destructive">{error}</p>}
        </div>
        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void run("decline")}>
          {busy === "decline" && <ProcessingMark size="icon" tone="current" decorative />}
          Remove
        </Button>
      </li>
    );
  }

  return (
    <li className="tx-row flex flex-wrap items-start gap-x-3 gap-y-3 rounded-lg px-3 py-3" aria-label={`${name} invitation`}>
      <InviteOrgMark name={name} size="sm" />
      <div className="min-w-0 flex-1 basis-64">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 text-body font-medium">
          <span className="min-w-0 truncate" title={name}>{name}</span>
          {deferred && <StateWord tone="attention" className="font-normal">You chose Decide later</StateWord>}
        </div>
        <p className="text-support text-muted-foreground">
          {inviter ? `${inviter} invited you as ${role}` : `You were invited as ${role}`}
          {invite.createdAt ? ` · ${ago(invite.createdAt)}` : ""} · Expires on {dayMonth(invite.expiresAt)}
        </p>
        {welcome && <p className="mt-1.5 text-body text-foreground">{readinessSummary(welcome)}</p>}
        {seatCovered && <p className="mt-0.5 text-support text-muted-foreground">Your seat is covered by {possessive(name)} Teams plan.</p>}
        {error && <p role="alert" className="mt-1.5 text-body text-destructive">{error}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void run("decline")}>
          {busy === "decline" && <ProcessingMark size="icon" tone="current" decorative />}
          Decline
        </Button>
        <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => openInvite(invite.id)}>Review</Button>
        <Button size="sm" disabled={busy !== null} onClick={() => void run("accept")}>
          {busy === "accept" && <ProcessingMark size="icon" tone="current" decorative />}
          Accept and join
        </Button>
      </div>
    </li>
  );
}
