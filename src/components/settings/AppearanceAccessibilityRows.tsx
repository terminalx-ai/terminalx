import { ChevronsUpDown } from "@/icons";
import { Switch } from "@/components/ui/controls";
import { cn } from "@/lib/cn";
import { COLOUR_VISION_MODES, setColourVision, setLowContrast, useTheme, type ColourVisionMode } from "@/lib/theme";
import { RegisteredSetting } from "./settingsRegistry";

/**
 * Appearance › Low contrast & Colour vision rows (PRO-172).
 */
export function AppearanceAccessibilityRows() {
  const { resolvedMode, lowContrast, colourVision } = useTheme();
  const inLightMode = resolvedMode === "light";

  return (
    <>
      <RegisteredSetting
        setting="appearance.lowContrast"
        description={
          inLightMode
            ? "Softer text and borders in dark palettes. Takes effect when a dark palette is active."
            : "Softer text and borders in dark palettes."
        }
        control={
          <Switch
            aria-label="Low contrast"
            checked={lowContrast}
            onCheckedChange={setLowContrast}
          />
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
    </>
  );
}
