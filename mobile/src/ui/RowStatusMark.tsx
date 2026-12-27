import {
  Check,
  Circle,
  CircleAlert,
  CircleDashed,
  CircleDot,
  CircleX,
  GitMerge,
  GitPullRequest,
  GitPullRequestDraft,
  LoaderCircle,
  ShieldAlert,
} from "lucide-react-native";
import type { StatusDescription } from "@terminalx/portable/sessionStatus";
import type { LiveStatusGroup, RowMark } from "@mobile/data/session-list";
import { StatusPinwheel } from "./StatusPinwheel";
import type { Palette } from "./theme";

/** Desktop 17.07 status-color mapping (`src/components/ui/SessionStatus.tsx`) for React Native. */
export function statusDescriptionColor(status: StatusDescription, palette: Palette, unread = false): string {
  switch (status.color) {
    // Work under way and what waits to be read are blue; amber is kept for what waits on the person.
    case "accent":
      return status.icon === "working" ? palette.info : palette.warning;
    case "info":
      return palette.info;
    case "del":
      return palette.danger;
    case "add":
      return palette.success;
    case "merged":
      return palette.success;
    case "soft":
      return unread ? palette.info : palette.muted;
    case "faint":
    default:
      return unread ? palette.info : palette.faint;
  }
}

/** The colour each mark and its words take (22.04 + desktop 17.07 parity). */
export function markColor(mark: RowMark, palette: Palette, status?: StatusDescription, unread = false): string {
  if (status) return statusDescriptionColor(status, palette, unread);
  if (mark === "working") return palette.info;
  if (mark === "answer" || mark === "approval") return palette.warning;
  if (mark === "done") return palette.success;
  if (mark === "failed") return palette.danger;
  return unread ? palette.info : palette.faint;
}

/** Live runtime status group color matching desktop `StatusGroups.tsx`. */
export function liveStatusColor(status: LiveStatusGroup, palette: Palette): string {
  switch (status) {
    case "needs_attention":
      return palette.warning;
    case "running":
      return palette.info;
    case "unread":
      return palette.info;
    case "idle":
      return palette.faint;
  }
}

/**
 * Group/chip icon for desktop's 4 live runtime status groups (`src/components/layout/StatusGroups.tsx`):
 * - Needs attention → CircleAlert (amber)
 * - Running → animated 4-dot StatusPinwheel when active, else LoaderCircle (blue/accent)
 * - Unread → CircleDot (blue/info)
 * - Idle → Circle (faint)
 */
export function LiveStatusGroupIcon({
  status,
  palette,
  size = 14,
  color,
  active = true,
}: {
  status: LiveStatusGroup;
  palette: Palette;
  size?: number;
  color?: string;
  active?: boolean;
}) {
  const tone = color ?? liveStatusColor(status, palette);
  switch (status) {
    case "needs_attention":
      return <CircleAlert size={size} color={tone} strokeWidth={2} />;
    case "running":
      return active
        ? <StatusPinwheel state="working" size={size} color={tone} testID="live-status-pinwheel" />
        : <LoaderCircle size={size} color={tone} strokeWidth={2} />;
    case "unread":
      return <CircleDot size={size} color={tone} strokeWidth={2} />;
    case "idle":
      return <Circle size={size} color={tone} strokeWidth={2} />;
  }
}

const DESKTOP_ICONS = {
  approval: ShieldAlert,
  attention: CircleAlert,
  failing: CircleX,
  pr: GitPullRequest,
  draft: GitPullRequestDraft,
  ready: GitMerge,
  merged: GitMerge,
  uncommitted: CircleDot,
  not_started: CircleDashed,
  none: Circle,
} as const;

/**
 * A session's or a tab's status mark matching desktop `StatusMarkIcon` (17.07) + 4-dot `StatusPinwheel`
 * for active processing + blue `CircleDot` for unread idle rows.
 */
export function RowStatusMark({
  mark,
  palette,
  size = 20,
  status,
  unread = false,
}: {
  mark: RowMark;
  palette: Palette;
  size?: number;
  status?: StatusDescription;
  unread?: boolean;
}) {
  const color = markColor(mark, palette, status, unread);
  if (mark === "working" || status?.icon === "working") {
    return <StatusPinwheel state="working" size={size - 2} color={color} />;
  }
  if (status) {
    if (status.icon === "none" && unread) {
      return <CircleDot size={size - 2} color={palette.info} strokeWidth={2} />;
    }
    const Icon = DESKTOP_ICONS[status.icon as keyof typeof DESKTOP_ICONS] ?? Circle;
    return <Icon size={size - 2} color={color} strokeWidth={2} />;
  }
  if (mark === "idle" && unread) {
    return <CircleDot size={size - 2} color={palette.info} strokeWidth={2} />;
  }
  const Icon = {
    answer: CircleAlert,
    approval: ShieldAlert,
    done: Check,
    failed: CircleX,
    idle: Circle,
  }[mark];
  return <Icon size={size - 2} color={color} strokeWidth={2} />;
}
