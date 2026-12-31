import { SwarmMascotAvatar } from "@/components/orchestration/SwarmMascotAvatar";
import { cn } from "@/lib/cn";

/**
 * The swarm's coordinator bee, sized to a slash-command icon slot (14px), so the
 * `/swarm` row and chip show the same bee as the Live Swarm board.
 */
export function SwarmBeeIcon({ className }: { className?: string }) {
  return (
    <span data-testid="slash-icon-swarm-bee" aria-hidden className={cn("flex size-3.5 shrink-0 items-center justify-center", className)}>
      <SwarmMascotAvatar isCoordinator variant="inline" size={14} />
    </span>
  );
}
