import { Check } from "@/icons";
import { cn } from "@/lib/cn";
import { ACCENTS, INK_ACCENT, THEME_DEFAULT_ACCENT, effectiveAccent, setAccent, useTheme } from "@/lib/theme";
import { RegisteredSetting } from "./settingsRegistry";

/**
 * Appearance › Accent (PRO-301): colour swatches for buttons, focus rings and
 * the working indicator. The active theme's own accent is marked as its default
 * and selecting it stores "default" so future theme changes keep following it.
 */
export function AppearanceAccentRow() {
  const { theme, resolvedMode, accent } = useTheme();
  const themeDefault = THEME_DEFAULT_ACCENT[theme];
  const activeSwatch = effectiveAccent(theme, accent);

  return (
    <RegisteredSetting
      setting="appearance.accent"
      control={
        <div role="radiogroup" aria-label="Accent" className="flex flex-wrap items-center gap-1.5">
          {(themeDefault === "ink" ? [INK_ACCENT, ...ACCENTS] : ACCENTS).map((item) => {
            const isDefault = item.id === themeDefault;
            const selected = activeSwatch === item.id;
            const swatch = resolvedMode === "dark" ? item.swatchDark : item.swatchLight;
            const label = isDefault ? `${item.name} (Theme default)` : item.name;
            return (
              <button
                key={item.id}
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={label}
                title={label}
                data-accent-swatch={item.id}
                data-theme-default={isDefault ? "true" : undefined}
                onClick={() => setAccent(item.id === "ink" || isDefault ? "default" : item.id)}
                className={cn(
                  "relative inline-flex size-6 items-center justify-center rounded-[8px] border transition-transform outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
                  selected ? "border-foreground scale-105" : "border-hairline-strong hover:scale-105",
                )}
                style={{ backgroundColor: swatch }}
              >
                {selected ? (
                  <Check
                    aria-hidden
                    className={cn("size-3.5", resolvedMode === "dark" ? "text-black" : "text-white")}
                  />
                ) : isDefault ? (
                  <span
                    aria-hidden
                    data-default-dot=""
                    className={cn("size-1.5 rounded-full", resolvedMode === "dark" ? "bg-black/70" : "bg-white/85")}
                  />
                ) : null}
              </button>
            );
          })}
        </div>
      }
    />
  );
}
