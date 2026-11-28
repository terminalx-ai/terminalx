import { unscaledTitlebarInset } from "@/lib/appZoom";
import { useShortcutKeys } from "@/lib/hotkeys";
import { setPrefs } from "@/lib/prefs";
import { joinKeycaps } from "@/lib/shortcuts";
import { TITLEBAR_INSET } from "./AppShell";
import { WindowControls } from "./WindowControls";

/**
 * Minimal Zen mode title bar (PRO-134, design 03.10): keeps only the drag strip
 * and the subtle "Zen mode · ⌘. to leave" pill so the conversation and composer
 * have the whole window.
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
        className="rounded-full px-2.5 py-0.5 text-[11.5px] text-faint outline-none transition-colors hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        {label}
      </button>
      <div className="ml-auto flex shrink-0 items-center">
        <WindowControls />
      </div>
    </header>
  );
}
