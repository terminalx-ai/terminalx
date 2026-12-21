import { ChevronLeft, ChevronRight } from "@/icons";
import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { goBack, goForward, useNavigationHistory } from "@/lib/navigationHistory";
import { HEADER_ICON_BUTTON } from "./HeaderChrome";

/**
 * Title bar Back / Forward buttons (PRO-134), wired to the navigation history stack.
 * Named in the app's tooltip with their current keys, and drawn like every other title strip button.
 */
export function NavigationButtons({ className }: { className?: string }) {
  const { canGoBack, canGoForward } = useNavigationHistory();
  return (
    <span className={className ?? "flex shrink-0 items-center gap-0.5"} data-testid="navigation-buttons">
      <WithTooltip label="Back" shortcut="nav.back">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Back"
          data-testid="nav-back"
          disabled={!canGoBack}
          onClick={() => goBack()}
          className={cn(HEADER_ICON_BUTTON, "text-faint disabled:opacity-35")}
        >
          <ChevronLeft />
        </Button>
      </WithTooltip>
      <WithTooltip label="Forward" shortcut="nav.forward">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Forward"
          data-testid="nav-forward"
          disabled={!canGoForward}
          onClick={() => goForward()}
          className={cn(HEADER_ICON_BUTTON, "text-faint disabled:opacity-35")}
        >
          <ChevronRight />
        </Button>
      </WithTooltip>
    </span>
  );
}
