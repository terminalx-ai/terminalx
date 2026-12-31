import { useState, type ComponentProps, type ReactNode } from "react";
import { returnFocusAfterKeyboardOnly } from "@/lib/focusReturn";
import { Popover } from "radix-ui";
import { initials } from "@/lib/cloudPeople";
import { cn } from "@/lib/cn";
import type { OrganizationMember } from "@/lib/organizationMembers";
import { PrivacyImage, externalImage } from "@/components/ui/privacy-image";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { SharedSlotsSection } from "./SharedSlotsSection";

export function memberName(member: OrganizationMember) {
  return member.displayName?.trim() || member.email || `User ${member.userId.slice(0, 8)}`;
}
function Photo({ member, className }: { member: OrganizationMember; className?: string }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const privacy = useDataPrivacy();
  const name = memberName(member);
  return (
    <span className={cn("flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-full bg-veil-strong text-body font-medium text-foreground", className)}>
      {member.photoUrl && failedUrl !== member.photoUrl && !(privacy.enabled && externalImage(member.photoUrl))
        ? <PrivacyImage className="size-full object-cover" src={member.photoUrl} alt={name} referrerPolicy="no-referrer" onError={() => setFailedUrl(member.photoUrl!)} />
        : <span aria-hidden>{initials(name)}</span>}
    </span>
  );
}

/** The same accessible profile, whether opened from a face or a member menu. */
export function MemberProfile({ member, online, open, onOpenChange, className, extra, ...buttonProps }: {
  member: OrganizationMember;
  online?: boolean;
  extra?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
} & Omit<ComponentProps<"button">, "children">) {
  const name = memberName(member);
  const joined = member.createdAt == null ? null : new Date(member.createdAt);
  const role = ({ owner: "Owner", admin: "Admin", member: "Member" } as Record<string, string>)[member.role] || member.role;
  const joinedText = joined && Number.isFinite(joined.getTime())
    ? `Joined ${joined.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}`
    : null;
  // What is known, on one line; nothing is said about what is not (2026-11-27 design pass).
  const about = [role, joinedText].filter(Boolean).join(" · ");
  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button type="button" aria-label={`View profile: ${name}`} className={cn("relative inline-flex size-7 shrink-0 rounded-[9px] outline-none focus-visible:ring-2 focus-visible:ring-accent", className)} {...buttonProps}>
          <Photo member={member} className="size-full" />
          {online && <span aria-label="Online" className="absolute bottom-0 right-0 size-1.5 rounded-full bg-add ring-1 ring-background" />}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content onCloseAutoFocus={returnFocusAfterKeyboardOnly} aria-label={`Profile of ${name}`} align="start" sideOffset={6} collisionPadding={12} sticky="always" className="z-(--z-menu) max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-24px))] w-72 max-w-[calc(100vw-1rem)] overflow-y-auto overscroll-contain scrollbar-thin rounded-lg bg-popover glass p-4 text-popover-foreground shadow-surface hairline outline-none">
          <div className="flex items-center gap-3">
            <span className="relative shrink-0">
              <Photo member={member} className="size-12 text-base" />
              <span data-testid="profile-presence" aria-label={online === undefined ? "Presence unavailable" : online ? "Online" : "Offline"} className={cn("absolute bottom-0 right-0 size-2.5 rounded-full ring-2 ring-popover", online ? "bg-add" : "bg-muted-foreground/30")} />
            </span>
            <div className="min-w-0">
              <p className="break-words text-body font-medium">{name}</p>
              {about && <p className="text-support text-muted-foreground">{about}</p>}
            </div>
          </div>
          {member.email && <p className="mt-3 break-all select-text text-body">{member.email}</p>}
          <SharedSlotsSection userId={member.userId} name={name} />
          {extra}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
