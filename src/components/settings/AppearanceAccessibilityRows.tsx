import { Segmented, Switch } from "@/components/ui/controls";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { COLOUR_VISION_MODES, CONTRAST_LEVELS, setColourVision, setContrast, useTheme, type ColourVisionMode, type ContrastLevel } from "@/lib/theme";
import { SettingsSelect } from "./SettingsCard";
import { RegisteredSetting } from "./settingsRegistry";

/**
 * Appearance › Contrast & Colour vision rows (PRO-172). Contrast is one setting: Default, Low or Strong.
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
          <Segmented<ContrastLevel>
            aria-label="Contrast"
            value={contrast}
            onChange={setContrast}
            options={CONTRAST_LEVELS.map((level) => ({ value: level.id, label: level.label }))}
          />
        }
      />
      <RegisteredSetting
        setting="appearance.colourVision"
        control={
          <SettingsSelect
              aria-label="Colour vision"
              value={colourVision}
              onChange={(event) => setColourVision(event.target.value as ColourVisionMode)}
            >
              {COLOUR_VISION_MODES.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.hint ? `${option.label} (${option.hint})` : option.label}
                </option>
              ))}
            </SettingsSelect>
        }
      />
      <RegisteredSetting
        setting="appearance.screenReader"
        control={<Switch aria-label="Screen reader mode" checked={prefs.screenReaderMode} onCheckedChange={(screenReaderMode) => setPrefs({ screenReaderMode })} />}
      />
    </>
  );
}
