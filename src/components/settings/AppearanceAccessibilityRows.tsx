import { ChevronsUpDown } from "@/icons";
import { SETTING_ROW_CLASS, Switch } from "@/components/ui/controls";
import { cn } from "@/lib/cn";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { COLOUR_VISION_MODES, CONTRAST_LEVELS, setColourVision, setContrast, useTheme, type ColourVisionMode, type ContrastLevel } from "@/lib/theme";
import { RegisteredSetting } from "./settingsRegistry";

/**
 * Appearance › Contrast & Colour vision rows (PRO-172). Contrast is one setting, Default, Low or Strong: the same one
 * the Contrast pills at the top of the tab change.
 */
export function AppearanceAccessibilityRows() {
  const { resolvedMode, contrast, colourVision } = useTheme();
  const prefs = usePrefs();
  const inLightMode = resolvedMode === "light";

  return (
    <>
      <RegisteredSetting
        setting="appearance.lowContrast"
        description={
          inLightMode && contrast === "low"
            ? "Low softens text and borders in dark palettes, so it takes effect when a dark palette is active. Strong sharpens them in every palette."
            : undefined
        }
        control={
          <span className={cn("relative inline-flex h-8 w-[220px] items-center rounded-full bg-well text-xs hairline focus-within:ring-2 focus-within:ring-ring/40")}>
            <select
              aria-label="Contrast level"
              value={contrast}
              onChange={(event) => setContrast(event.target.value as ContrastLevel)}
              className="h-full w-full cursor-default appearance-none bg-transparent pl-3.5 pr-8 text-xs text-foreground outline-none"
            >
              {CONTRAST_LEVELS.map((level) => (
                <option key={level.id} value={level.id}>{level.label}</option>
              ))}
            </select>
            <ChevronsUpDown aria-hidden className="pointer-events-none absolute right-2.5 size-3.5 text-faint" />
          </span>
        }
      />
      <RegisteredSetting
        setting="appearance.colourVision"
        control={
          <span className={cn("relative inline-flex h-8 w-[220px] items-center rounded-full bg-well text-xs hairline focus-within:ring-2 focus-within:ring-ring/40")}>
            <select
              aria-label="Colour vision"
              value={colourVision}
              onChange={(event) => setColourVision(event.target.value as ColourVisionMode)}
              className="h-full w-full cursor-default appearance-none bg-transparent pl-3.5 pr-8 text-xs text-foreground outline-none"
            >
              {COLOUR_VISION_MODES.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.hint ? `${option.label} (${option.hint})` : option.label}
                </option>
              ))}
            </select>
            <ChevronsUpDown aria-hidden className="pointer-events-none absolute right-2.5 size-3.5 text-faint" />
          </span>
        }
      />
      <div className={cn(SETTING_ROW_CLASS, "gap-2 py-4")} data-testid="screen-reader-mode-row">
        <div className="flex items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">Screen reader mode</div>
            <div className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Announces live agent turn updates, removes distracting animations, strengthens focus outlines, and keeps hover-only controls visible.
            </div>
          </div>
          <div className="shrink-0">
            <Switch
              aria-label="Screen reader mode"
              checked={prefs.screenReaderMode}
              onCheckedChange={(screenReaderMode) => setPrefs({ screenReaderMode })}
            />
          </div>
        </div>
      </div>
    </>
  );
}
