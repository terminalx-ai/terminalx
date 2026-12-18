import type { ComponentType } from "react";
import { BookOpen, Bot as BotIcon, ClipboardList, Cloud, Compass, Eye, FlaskConical, Laptop, MapPin, PenTool, Rocket, Server, ShieldCheck } from "@/icons";
import { runsOnPlace, type BotRunsOn } from "@/types/bots";
import { cn } from "@/lib/cn";
import { BotMascotAvatar } from "./BotMascotAvatar";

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
  sm: "size-7 rounded-lg [&_svg]:size-3.5",
  md: "size-10 rounded-xl [&_svg]:size-[18px]",
  lg: "size-12 rounded-2xl [&_svg]:size-6",
} as const;

/**
 * A bot's avatar (PRO-467): illustrated mascot character avatar for bots,
 * with a small pause dot in its corner when paused.
 */
export function BotAvatar({
  roleTemplateId,
  botId,
  size = "sm",
  paused = false,
  className,
}: {
  roleTemplateId: string;
  botId?: string;
  size?: keyof typeof SIZES;
  paused?: boolean;
  className?: string;
}) {
  return (
    <span
      aria-hidden
      className={cn("relative inline-flex shrink-0 items-center justify-center", className)}
      data-testid="bot-avatar"
      data-role={roleTemplateId}
    >
      <BotMascotAvatar botId={botId} roleTemplateId={roleTemplateId} size={size} paused={paused} />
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
