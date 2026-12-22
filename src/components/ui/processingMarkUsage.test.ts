// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every "loading", "processing" or "working" sign in the app is the one status mark (StatusPinwheel / ProcessingMark):
 * four dots that light up one after another. A spinning loader icon or a spinning class is a second language for the
 * same thing, so it may not come back. Determinate progress bars, skeleton placeholders and the dictation recording dot
 * are a different meaning and do not use these names.
 */

const SRC = join(__dirname, "..", "..");

/** Files that may name the spinner icons: the drawn icon set itself defines them. */
const ALLOWLIST = new Set([
  "icons/drawn.tsx",
  "icons/index.ts",
  "icons/glyphs/core.ts",
  "icons/glyphs/aliases.ts",
]);

const FORBIDDEN = /\b(Loader2|LoaderCircle)(Icon)?\b|animate-spin\b/g;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    if (!/\.(ts|tsx)$/.test(entry.name) || /\.test\.(ts|tsx)$/.test(entry.name) || entry.name.endsWith(".d.ts")) return [];
    return [path];
  });
}

/**
 * Pulsing is kept for what is not a status: skeleton placeholders holding the shape of content, the indeterminate
 * progress bar, and the dictation recording dot. A pulsing status dot is the status mark instead.
 */
const PULSE_ALLOWLIST = new Map<string, string>([
  ["components/artifacts/LocalArtifactsTab.tsx", "skeleton cards"],
  ["components/changes/BugCatcherPanel.tsx", "skeleton lines"],
  ["components/changes/CombinedDiffView.tsx", "skeleton lines"],
  ["components/changes/SemanticReviewGuide.tsx", "skeleton lines"],
  ["components/layout/RightPanelNewTabHub.tsx", "skeleton lines"],
  ["components/session/ContinuationDialog.tsx", "skeleton blocks"],
  ["components/ui/SurfaceState.tsx", "skeleton rows"],
  ["components/settings/SparseCheckoutDialog.tsx", "size skeleton while measuring"],
  ["components/start/ProjectStartDialogs.tsx", "indeterminate progress bar"],
  ["components/browser/BrowserView.tsx", "indeterminate page-loading bar"],
  ["components/chat/Dictation.tsx", "recording dot and microphone"],
]);

const PULSE = /animate-pulse(-soft)?\b|running-dot-\d/g;

describe("processing mark usage", () => {
  it("has no pulsing status dot outside skeletons, progress bars and the recording dot", () => {
    const hits: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const name = relative(SRC, file).split(sep).join("/");
      if (PULSE_ALLOWLIST.has(name)) continue;
      readFileSync(file, "utf8").split("\n").forEach((line, index) => {
        for (const match of line.matchAll(PULSE)) hits.push(`${name}:${index + 1} ${match[0]}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it("has no spinning loader outside the allowlist", () => {
    const hits: string[] = [];
    for (const file of sourceFiles(SRC)) {
      const name = relative(SRC, file).split(sep).join("/");
      if (ALLOWLIST.has(name)) continue;
      readFileSync(file, "utf8").split("\n").forEach((line, index) => {
        for (const match of line.matchAll(FORBIDDEN)) hits.push(`${name}:${index + 1} ${match[0]}`);
      });
    }
    expect(hits).toEqual([]);
  });

  it("still knows where the allowlisted files are", () => {
    const names = new Set(sourceFiles(SRC).map((file) => relative(SRC, file).split(sep).join("/")));
    for (const allowed of [...ALLOWLIST, ...PULSE_ALLOWLIST.keys()]) expect(names.has(allowed), allowed).toBe(true);
  });
});
