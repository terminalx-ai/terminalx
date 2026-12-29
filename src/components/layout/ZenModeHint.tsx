import { Button } from "@/components/ui/button";
import { WithTooltip } from "@/components/ui/tooltip";
import { Minimize2 } from "@/icons";
import { unscaledTitlebarInset } from "@/lib/appZoom";
import { cn } from "@/lib/cn";
import { useShortcutKeys } from "@/lib/hotkeys";
import { setPrefs } from "@/lib/prefs";
import { joinKeycaps } from "@/lib/shortcuts";
import { TITLEBAR_INSET } from "./AppShell";
import { HEADER_ICON_BUTTON } from "./HeaderChrome";
import { WindowControls } from "./WindowControls";

/**
 * Minimal Zen mode title bar (PRO-134, design 03.10): keeps only the drag strip,
 * the subtle "Zen mode · ⌘. to leave" pill and a Restore button, so the
 * conversation and composer have the whole window. Restore is where the header's
 * own Zen button is with the side panel closed: before the panel toggle's 28px
 * and the gutter of the sheet, neither of which is drawn here.
 */
export function ZenModeBar() {
  const keys = useShortcutKeys("app.zenMode");
  const label = keys.length ? `Zen mode · ${joinKeycaps(keys)} to leave` : "Zen mode · click to leave";
  return (
    <header
      data-tauri-drag-region="deep"
      data-testid="zen-mode-bar"
      className="flex h-(--titlebar-h) shrink-0 items-center justify-center px-2"
      style={{ paddingLeft: unscaledTitlebarInset(TITLEBAR_INSET) }}
    >
      <button
        type="button"
        data-testid="zen-mode-hint"
        onClick={() => setPrefs({ zenMode: false })}
        className="rounded-[6px] px-2.5 py-0.5 text-xs text-faint outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        {label}
      </button>
      <div className="ml-auto flex shrink-0 items-center">
        <WithTooltip label="Restore split view" shortcut="app.zenMode">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Restore split view"
            data-testid="zen-mode-restore"
            className={cn(HEADER_ICON_BUTTON, "mr-[calc(30px+var(--card-gap,8px))] bg-veil-strong text-foreground")}
            onClick={() => setPrefs({ zenMode: false })}
          >
            <Minimize2 />
          </Button>
        </WithTooltip>
        <WindowControls />
      </div>
    </header>
  );
}
