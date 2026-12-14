import type { ComponentType } from "react";
import { BookOpen, Bot as BotIcon, ClipboardList, Cloud, Compass, Eye, FlaskConical, Laptop, MapPin, PenTool, Rocket, Server, ShieldCheck } from "@/icons";
import { runsOnPlace, type BotRunsOn } from "@/types/bots";
import { cn } from "@/lib/cn";

/** A role's mark: its icon and colour. Each of the 8 built-in roles has its own subtle tinted palette. */
const ROLE_MARKS: Record<string, { icon: ComponentType<{ className?: string }>; tone: string }> = {
  cto: { icon: Compass, tone: "bg-accent/15 text-accent" },
  "chief-of-staff": { icon: ClipboardList, tone: "bg-warning/15 text-warning" },
  "ux-designer": { icon: PenTool, tone: "bg-thinking/15 text-thinking" },
  "qa-engineer": { icon: FlaskConical, tone: "bg-teal-500/15 text-teal-600 dark:text-teal-400" },
  "release-manager": { icon: Rocket, tone: "bg-rose-500/15 text-rose-600 dark:text-rose-400" },
  "docs-writer": { icon: BookOpen, tone: "bg-indigo-500/15 text-indigo-600 dark:text-indigo-400" },
  "security-auditor": { icon: ShieldCheck, tone: "bg-add/15 text-add" },
  watcher: { icon: Eye, tone: "bg-info/15 text-info" },
};

const FALLBACK = { icon: BotIcon, tone: "bg-muted-foreground/15 text-muted-foreground" };

export function roleMark(roleTemplateId: string) {
  return ROLE_MARKS[roleTemplateId] ?? FALLBACK;
}

const SIZES = {
  xs: "size-4 rounded-[4px] [&_svg]:size-2.5",
  sm: "size-7 rounded-md [&_svg]:size-3.5",
  md: "size-9 rounded-lg [&_svg]:size-4",
  lg: "size-12 rounded-xl [&_svg]:size-6",
} as const;

/**
 * A bot's avatar (PRO-467): its role's icon on its role's colour. Shared by the sidebar, the Bots page and later
 * screens. A paused bot carries a small pause mark in its corner.
 */
export function BotAvatar({ roleTemplateId, size = "sm", paused = false, className }: { roleTemplateId: string; size?: keyof typeof SIZES; paused?: boolean; className?: string }) {
  const { icon: Icon, tone } = roleMark(roleTemplateId);
  return (
    <span aria-hidden className={cn("relative inline-flex shrink-0 items-center justify-center", SIZES[size], tone, className)} data-testid="bot-avatar" data-role={roleTemplateId}>
      <Icon />
      {paused && <span className="absolute -bottom-0.5 -right-0.5 size-2 rounded-full bg-warning ring-2 ring-background" data-testid="bot-avatar-paused" />}
    </span>
  );
}

/** Where a bot runs, as an icon: this Mac, or a neutral place mark for a place a newer app wrote. */
export function RunsOnIcon({ runsOn, className }: { runsOn: BotRunsOn; className?: string }) {
  const kind = runsOnPlace(runsOn).kind;
  if (kind === "thisMac") return <Laptop className={className} />;
  if (kind === "cloud") return <Cloud className={className} />;
  if (kind === "machine") return <Server className={className} />;
  return <MapPin className={className} />;
}
