import { AtSign, Share2, X } from "@/icons";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { externalImage } from "@/components/ui/privacy-image";
import type { MentionPerson } from "@/lib/mentions";
import type { Participant } from "@terminalx/portable/workspaceCollab";

/** Role words as the workspace's people list says them. */
const ROLE_WORD: Record<string, string> = { manager: "Admin", driver: "Driver", viewer: "Viewer" };

/**
 * The second line of a person's row in the `@` menu (design 13.02): their
 * email, then, while they are in the workspace, their role and where.
 */
export function personDetail(person: MentionPerson, here: Pick<Participant, "role" | "tabId" | "activity"> | undefined, tabId: string): string {
  const parts = [person.email];
  if (here) {
    parts.push(ROLE_WORD[here.role] ?? here.role);
    parts.push(here.activity === "typing" ? "typing" : here.tabId === tabId ? "in this tab" : "here");
  }
  return parts.filter(Boolean).join(" · ");
}

/** A person's face; no outside photo while data privacy is on. */
export function PersonAvatar({ person, online, className }: { person: MentionPerson; online?: boolean; className?: string }) {
  const privacy = useDataPrivacy().enabled;
  const photo = person.photoUrl && !(privacy && externalImage(person.photoUrl)) ? person.photoUrl : null;
  return <Avatar name={person.name} photoUrl={photo} presence={online ? "online" : undefined} decorative className={className} />;
}

/** `@Name` as a chip, in the composer and in the transcript (design 13.03). The text under it stays `@Name`. */
export function MentionChip({ person, className }: { person: MentionPerson; className?: string }) {
  return (
    <span
      className={cn("mx-0.5 inline-flex h-[22px] items-center gap-1 rounded-md bg-mention/15 pl-[3px] pr-1.5 align-[1px] text-xs font-medium text-mention", className)}
      data-testid="mention-chip"
      data-user-id={person.userId}
    >
      <PersonAvatar person={person} className="size-4 select-none text-3xs" />
      {/* Copying the message gives back what was typed. */}
      <span aria-hidden className="sr-only">@</span>
      {person.name}
    </span>
  );
}

/** Who the draft mentions, above the text, each with its remove button. */
export function MentionChips({ people, onRemove }: { people: readonly MentionPerson[]; onRemove: (person: MentionPerson) => void }) {
  if (!people.length) return null;
  return (
    <div className="mb-1 flex flex-wrap items-center gap-1 px-1" aria-label="Mentioned people" data-testid="composer-mentions">
      {people.map((person) => (
        <span key={person.userId} className="inline-flex items-center">
          <MentionChip person={person} className="mx-0 rounded-r-none pr-1" />
          <button
            type="button"
            aria-label={`Remove mention of ${person.name}`}
            onClick={() => onRemove(person)}
            className="flex h-[22px] items-center rounded-r-md bg-mention/15 pr-1 text-mention/80 hover:text-mention outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
          >
            <X className="size-3" />
          </button>
        </span>
      ))}
    </div>
  );
}

/**
 * Why a mention did not go: someone cannot watch the workspace, the check
 * could not be made, or the sender is over their mention budget (PRO-141),
 * before the message was sent (`too-fast`) or after it (`not-delivered`).
 */
export type MentionRefused = { kind: "no-access"; message: string } | { kind: "unchecked" } | { kind: "too-fast" } | { kind: "not-delivered" };

const REFUSED: Record<Exclude<MentionRefused["kind"], "no-access">, string> = {
  unchecked: "Couldn't check who can follow this workspace, so nothing was sent. Try again, or remove the mention.",
  "too-fast": "You're sending mentions too fast, so nothing was sent. Wait a minute, then try again.",
  "not-delivered": "Your message was sent, but you're sending mentions too fast, so nobody was told about this mention.",
};

/** The server's answer to a sender over their mention budget. */
export function mentionsTooFast(error: unknown): boolean {
  return !!error && typeof error === "object" && (error as { code?: unknown }).code === "cloud_workspace_rate_limited";
}

/**
 * Nothing was sent and nobody was told (design 14.07): someone mentioned
 * cannot watch the workspace. Share opens the workspace's Share dialog.
 */
export function MentionRefusal({ refused, onShare, onDismiss }: { refused: MentionRefused; onShare: () => void; onDismiss: () => void }) {
  const message = refused.kind === "no-access" ? refused.message : REFUSED[refused.kind];
  return (
    <div role="alert" className="mb-2 flex items-center gap-2.5 rounded-lg border border-mention/40 bg-[color-mix(in_oklab,var(--color-composer)_95%,var(--color-mention)_5%)] px-3 py-2 text-xs text-foreground shadow-surface" data-testid="mention-refused">
      <AtSign aria-hidden className="size-3.5 shrink-0 text-mention" />
      <span className="min-w-0 flex-1">{message}</span>
      {refused.kind === "no-access" && (
        <Button variant="outline" size="sm" className="h-6 shrink-0 gap-1 px-2 text-xs" onClick={onShare} data-testid="mention-refused-share">
          <Share2 className="size-3" />
          Share
        </Button>
      )}
      <button type="button" aria-label="Dismiss" onClick={onDismiss} className="shrink-0 rounded text-muted-foreground hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40">
        <X className="size-3.5" />
      </button>
    </div>
  );
}
