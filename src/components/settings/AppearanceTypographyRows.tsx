import { useEffect, useState } from "react";
import { ChevronsUpDown } from "@/icons";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { cn } from "@/lib/cn";
import {
  APP_ZOOM_PERCENT_OPTIONS,
  resetAppZoom,
  setAppZoom,
  useAppZoom,
  zoomFactorToPercent,
  zoomPercentToFactor,
} from "@/lib/appZoom";
import {
  CODE_FONT_OPTIONS,
  MAX_TERMINAL_FONT_SIZE,
  MIN_TERMINAL_FONT_SIZE,
  missingFontMessage,
  resolveCodeFont,
  resolveTerminalFont,
  sanitizeFontName,
  type CodeFontPreset,
} from "@/lib/fonts";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { RegisteredSetting } from "./settingsRegistry";

/**
 * Appearance › App zoom, Code font, Code ligatures, Terminal font and
 * Terminal font size rows with live previews (PRO-165).
 */
export function AppearanceTypographyRows() {
  const prefs = usePrefs();
  const zoom = useAppZoom();
  const zoomPercent = zoomFactorToPercent(zoom);

  const [codeCustomDraft, setCodeCustomDraft] = useState(prefs.codeFontCustom);
  const [terminalDraft, setTerminalDraft] = useState(prefs.terminalFont);

  useEffect(() => {
    setCodeCustomDraft(prefs.codeFontCustom);
  }, [prefs.codeFontCustom]);

  useEffect(() => {
    setTerminalDraft(prefs.terminalFont);
  }, [prefs.terminalFont]);

  const resolvedCode = resolveCodeFont(prefs.codeFont, prefs.codeFontCustom);
  const resolvedTerminal = resolveTerminalFont(prefs.terminalFont);

  const applyCodeCustom = () => {
    setPrefs({ codeFont: "custom", codeFontCustom: sanitizeFontName(codeCustomDraft) });
  };

  const applyTerminalFont = () => {
    setPrefs({ terminalFont: sanitizeFontName(terminalDraft) });
  };

  return (
    <>
      <RegisteredSetting
        setting="appearance.appZoom"
        control={
          <div className="flex items-center gap-2">
            {zoomPercent !== 100 && (
              <Button
                variant="ghost"
                size="xs"
                onClick={() => {
                  resetAppZoom();
                  setPrefs({ appZoom: 100 });
                }}
              >
                Reset
              </Button>
            )}
            <span className="relative inline-flex h-8 w-24 items-center rounded-full bg-well text-xs hairline focus-within:ring-2 focus-within:ring-ring/40">
              <select
                aria-label="App zoom"
                value={String(zoomPercent)}
                onChange={(event) => {
                  const pct = Number(event.target.value);
                  setAppZoom(zoomPercentToFactor(pct));
                  setPrefs({ appZoom: pct });
                }}
                className="h-full w-full cursor-default appearance-none bg-transparent pl-3.5 pr-8 text-xs tabular-nums text-foreground outline-none"
              >
                {APP_ZOOM_PERCENT_OPTIONS.map((pct) => (
                  <option key={pct} value={String(pct)}>
                    {pct}%
                  </option>
                ))}
              </select>
              <ChevronsUpDown aria-hidden className="pointer-events-none absolute right-2.5 size-3.5 text-faint" />
            </span>
          </div>
        }
      />

      <RegisteredSetting
        setting="appearance.codeFont"
        stacked
        control={
          <div className="flex flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="relative inline-flex h-8 w-44 items-center rounded-full bg-well text-xs hairline focus-within:ring-2 focus-within:ring-ring/40">
                <select
                  aria-label="Code font"
                  value={prefs.codeFont}
                  onChange={(event) => setPrefs({ codeFont: event.target.value as CodeFontPreset })}
                  className="h-full w-full cursor-default appearance-none bg-transparent pl-3.5 pr-8 text-xs text-foreground outline-none"
                >
                  {CODE_FONT_OPTIONS.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
                </select>
                <ChevronsUpDown aria-hidden className="pointer-events-none absolute right-2.5 size-3.5 text-faint" />
              </span>

              {prefs.codeFont === "custom" && (
                <div className="flex min-w-0 flex-1 items-center gap-1.5">
                  <input
                    type="text"
                    aria-label="Custom code font name"
                    value={codeCustomDraft}
                    onChange={(event) => setCodeCustomDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        applyCodeCustom();
                      }
                    }}
                    placeholder="For example: Berkeley Mono or JetBrains Mono"
                    className="h-7 min-w-44 flex-1 rounded-md border border-border bg-well px-2.5 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring"
                  />
                  <Button size="sm" variant="outline" onClick={applyCodeCustom}>
                    Apply
                  </Button>
                </div>
              )}
            </div>

            {resolvedCode.missingFont && (
              <p role="alert" data-testid="code-font-error" className="text-xs text-destructive">
                {missingFontMessage(resolvedCode.missingFont)}
              </p>
            )}

            <pre
              data-code-preview=""
              data-testid="code-font-preview"
              className="overflow-x-auto rounded-lg border border-hairline bg-well px-3 py-2 text-xs leading-relaxed text-foreground select-text"
              style={{
                fontFamily: resolvedCode.fontFamily,
                fontFeatureSettings: prefs.codeLigatures ? '"liga" 1, "calt" 1' : '"liga" 0, "calt" 0',
                fontVariantLigatures: prefs.codeLigatures ? "contextual" : "none",
              }}
            >
              <code>{`const ready = (a: number, b: number) => a !== b && a <= b;`}</code>
            </pre>
          </div>
        }
      />

      <RegisteredSetting
        setting="appearance.codeLigatures"
        control={
          <Switch
            aria-label="Code ligatures"
            checked={prefs.codeLigatures}
            onCheckedChange={(codeLigatures) => setPrefs({ codeLigatures })}
          />
        }
      />

      <RegisteredSetting
        setting="appearance.terminalFont"
        stacked
        control={
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                aria-label="Terminal font"
                value={terminalDraft}
                onChange={(event) => setTerminalDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    applyTerminalFont();
                  }
                }}
                onBlur={() => {
                  if (sanitizeFontName(terminalDraft) !== prefs.terminalFont) applyTerminalFont();
                }}
                placeholder="Leave empty for Geist Mono"
                className="h-7 min-w-0 flex-1 rounded-md border border-border bg-well px-2.5 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring"
              />
              <Button size="sm" variant="outline" onClick={applyTerminalFont}>
                Apply
              </Button>
            </div>
            {resolvedTerminal.missingFont && (
              <p role="alert" data-testid="terminal-font-error" className="text-xs text-destructive">
                {missingFontMessage(resolvedTerminal.missingFont)}
              </p>
            )}
          </div>
        }
      />

      <RegisteredSetting
        setting="appearance.terminalFontSize"
        stacked
        control={
          <div className="flex flex-col gap-2">
            <div className="flex items-center gap-3">
              <input
                type="range"
                aria-label="Terminal font size"
                min={MIN_TERMINAL_FONT_SIZE}
                max={MAX_TERMINAL_FONT_SIZE}
                step={1}
                value={prefs.terminalFontSize}
                onChange={(event) => setPrefs({ terminalFontSize: Number(event.target.value) })}
                className="h-1.5 w-44 accent-accent"
              />
              <span data-testid="terminal-font-size-value" className="w-10 text-xs tabular-nums text-muted-foreground">
                {prefs.terminalFontSize} px
              </span>
            </div>

            <div
              data-terminal-preview=""
              data-testid="terminal-font-preview"
              className={cn(
                "overflow-x-auto rounded-lg border border-hairline bg-terminal px-3 py-2 leading-snug text-foreground select-text",
              )}
              style={{
                fontFamily: resolvedTerminal.fontFamily,
                fontSize: `${prefs.terminalFontSize}px`,
              }}
            >
              <div>
                <span className="text-info">~/project</span>{" "}
                <span className="text-add">{"\ue0a0 main"}</span>{" "}
                <span className="text-muted-foreground">{"\u276f"}</span>{" "}
                <span>pnpm test</span>
              </div>
              <div className="text-muted-foreground">{"\u2713"} 42 passed (1.18s)</div>
            </div>
          </div>
        }
      />
    </>
  );
}
