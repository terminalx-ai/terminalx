import { ChevronsUpDown } from "@/icons";
import { cn } from "@/lib/cn";
import { CODE_THEMES, codeThemeTokens, type CodeThemeId, type MarkdownStyle } from "@/lib/codeThemes";
import { resolveCodeFont } from "@/lib/fonts";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { useTheme } from "@/lib/theme";
import { RegisteredSetting } from "./settingsRegistry";

const DARK_CODE_THEMES = CODE_THEMES.filter((theme) => theme.group === "dark");
const LIGHT_CODE_THEMES = CODE_THEMES.filter((theme) => theme.group === "light");

const MARKDOWN_STYLES: readonly { id: MarkdownStyle; label: string; hint: string }[] = [
  { id: "default", label: "Default", hint: "Sans serif, full width" },
  { id: "tufte", label: "Tufte", hint: "Serif body, narrow measure, side notes" },
];

/**
 * Appearance › Code theme & Markdown style rows, each with a live preview (PRO-168).
 */
export function AppearanceCodeMarkdownRows() {
  const prefs = usePrefs();
  const { resolvedMode } = useTheme();
  const tokens = codeThemeTokens(prefs.codeTheme, resolvedMode);
  const codeFont = resolveCodeFont(prefs.codeFont, prefs.codeFontCustom);

  return (
    <>
      <RegisteredSetting
        setting="appearance.codeTheme"
        stacked
        control={
          <div className="flex flex-col gap-2">
            <span className="relative inline-flex h-7 w-56 items-center rounded-md bg-well text-xs hairline focus-within:ring-2 focus-within:ring-ring/40">
              <select
                aria-label="Code theme"
                value={prefs.codeTheme}
                onChange={(event) => setPrefs({ codeTheme: event.target.value as CodeThemeId })}
                className="h-full w-full cursor-default appearance-none bg-transparent pl-2.5 pr-7 text-xs text-foreground outline-none"
              >
                <optgroup label="Dark">
                  {DARK_CODE_THEMES.map((theme) => (
                    <option key={theme.id} value={theme.id}>
                      {theme.name}
                    </option>
                  ))}
                </optgroup>
                <optgroup label="Light">
                  {LIGHT_CODE_THEMES.map((theme) => (
                    <option key={theme.id} value={theme.id}>
                      {theme.name}
                    </option>
                  ))}
                </optgroup>
              </select>
              <ChevronsUpDown aria-hidden className="pointer-events-none absolute right-2 size-3 text-faint" />
            </span>

            <pre
              data-code-preview=""
              data-testid="code-theme-preview"
              data-code-theme-id={prefs.codeTheme}
              className="overflow-x-auto rounded-lg border border-hairline px-3 py-2.5 text-xs leading-relaxed select-text"
              style={{
                backgroundColor: tokens.background,
                color: tokens.foreground,
                fontFamily: codeFont.fontFamily,
                fontFeatureSettings: prefs.codeLigatures ? '"liga" 1, "calt" 1' : '"liga" 0, "calt" 0',
                fontVariantLigatures: prefs.codeLigatures ? "contextual" : "none",
              }}
            >
              <code>
                <span style={{ color: tokens.comment, fontStyle: "italic" }}>{"// Compute contrast ratio for accessible themes\n"}</span>
                <span style={{ color: tokens.keyword }}>export function</span>{" "}
                <span style={{ color: tokens.function }}>contrastRatio</span>
                {"("}
                <span style={{ color: tokens.property }}>fg</span>
                {": "}
                <span style={{ color: tokens.type }}>Rgb</span>
                {", "}
                <span style={{ color: tokens.property }}>bg</span>
                {": "}
                <span style={{ color: tokens.type }}>Rgb</span>
                {"): "}
                <span style={{ color: tokens.type }}>number</span>
                {" {\n  "}
                <span style={{ color: tokens.keyword }}>const</span>
                {" label = "}
                <span style={{ color: tokens.string }}>&quot;WCAG AA&quot;</span>
                {";\n  "}
                <span style={{ color: tokens.keyword }}>return</span>{" "}
                <span style={{ color: tokens.number }}>4.5</span>
                {" <= ratio ? "}
                <span style={{ color: tokens.number }}>1</span>
                {" : "}
                <span style={{ color: tokens.number }}>0</span>
                {";\n}"}
              </code>
            </pre>
          </div>
        }
      />

      <RegisteredSetting
        setting="appearance.markdownStyle"
        stacked
        control={
          <div className="flex flex-col gap-2">
            <div role="radiogroup" aria-label="Markdown style" className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {MARKDOWN_STYLES.map((style) => {
                const selected = prefs.markdownStyle === style.id;
                return (
                  <button
                    key={style.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-markdown-style-option={style.id}
                    onClick={() => setPrefs({ markdownStyle: style.id })}
                    className={cn(
                      "flex flex-col items-start gap-0.5 rounded-lg border px-3 py-2 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                      selected ? "border-ring bg-selected/60 text-foreground" : "border-hairline bg-well/60 text-muted-foreground hover:border-border hover:text-foreground",
                    )}
                  >
                    <span className="text-xs font-medium text-foreground">{style.label}</span>
                    <span className="text-2xs text-muted-foreground">{style.hint}</span>
                  </button>
                );
              })}
            </div>

            <div
              data-testid="markdown-style-preview"
              data-markdown-style={prefs.markdownStyle}
              className={cn(
                "prose-preview rounded-lg border border-hairline bg-card px-4 py-3 text-foreground",
                prefs.markdownStyle === "tufte" ? "font-serif" : "font-sans",
              )}
            >
              <div className="prose-chat">
                <div className={cn("font-medium", prefs.markdownStyle === "tufte" ? "text-lg font-normal" : "text-sm font-semibold")}>
                  Architecture notes
                </div>
                <p className={cn("mt-1.5", prefs.markdownStyle === "tufte" ? "max-w-[55ch] text-sm leading-relaxed" : "text-xs leading-normal text-muted-foreground")}>
                  Long specifications read more calmly with generous rhythm and notes kept beside the text
                  <sup className="ml-0.5 text-2xs text-muted-foreground">1</sup> rather than buried at the bottom.
                </p>
                {prefs.markdownStyle === "tufte" ? (
                  <aside className="tufte-sidenote mt-2" data-testid="markdown-preview-sidenote">
                    <span className="tufte-sidenote-number">1</span>
                    Side notes appear in the margin on wide previews.
                  </aside>
                ) : (
                  <div className="mt-2 border-t border-hairline pt-1.5 text-2xs text-faint">
                    1. Footnotes sit below the document in the default style.
                  </div>
                )}
              </div>
            </div>
          </div>
        }
      />
    </>
  );
}
