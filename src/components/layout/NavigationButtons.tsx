import { ChevronLeft, ChevronRight } from "@/icons";
import { Button } from "@/components/ui/button";
import { useShortcutKeys } from "@/lib/hotkeys";
import { goBack, goForward, useNavigationHistory } from "@/lib/navigationHistory";
import { joinKeycaps } from "@/lib/shortcuts";

/**
 * Title bar Back / Forward buttons (PRO-134), wired to the navigation history stack.
 */
export function NavigationButtons({ className }: { className?: string }) {
  const { canGoBack, canGoForward } = useNavigationHistory();
  const backKeys = useShortcutKeys("nav.back");
  const forwardKeys = useShortcutKeys("nav.forward");
  const backTitle = backKeys.length ? `Back (${joinKeycaps(backKeys)})` : "Back";
  const forwardTitle = forwardKeys.length ? `Forward (${joinKeycaps(forwardKeys)})` : "Forward";
  return (
    <span className={className ?? "flex shrink-0 items-center gap-0.5"} data-testid="navigation-buttons">
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Back"
        title={backTitle}
        data-testid="nav-back"
        disabled={!canGoBack}
        onClick={() => goBack()}
        className="text-faint hover:text-foreground disabled:opacity-35"
      >
        <ChevronLeft />
      </Button>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="Forward"
        title={forwardTitle}
        data-testid="nav-forward"
        disabled={!canGoForward}
        onClick={() => goForward()}
        className="text-faint hover:text-foreground disabled:opacity-35"
      >
        <ChevronRight />
      </Button>
    </span>
  );
}
