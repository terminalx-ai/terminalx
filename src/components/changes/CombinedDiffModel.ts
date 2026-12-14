import { useMemo, useRef } from "react";
import { buildCombinedDiffModel, type CombinedDiffFile, type CombinedDiffFileInput } from "@/lib/diffReview";

interface Entry {
  input: CombinedDiffFileInput;
  hideWhitespace: boolean;
  file: CombinedDiffFile;
  lines: { before: string[] | null; after: string[] | null };
}

function splitLines(text: string | null | undefined): string[] | null {
  if (text == null) return null;
  if (!text.length) return [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function equalInput(a: CombinedDiffFileInput, b: CombinedDiffFileInput): boolean {
  const keys = Object.keys(a) as (keyof CombinedDiffFileInput)[];
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/** Rebuild only the entries that changed as bounded reads settle. The cache
 * contains exactly the current comparison, so it cannot retain old reviews. */
export function useCombinedDiffModel(inputs: readonly CombinedDiffFileInput[], hideWhitespace: boolean) {
  const previous = useRef(new Map<string, Entry>());
  return useMemo(() => {
    const next = new Map<string, Entry>();
    const files = inputs.map((input) => {
      const prior = previous.current.get(input.path);
      if (prior && prior.hideWhitespace === hideWhitespace && equalInput(prior.input, input)) {
        next.set(input.path, prior);
        return prior.file;
      }
      const file = buildCombinedDiffModel([input], { hideWhitespace }).files[0];
      const lines = prior && prior.input.before === input.before && prior.input.after === input.after
        ? prior.lines : { before: splitLines(input.before), after: splitLines(input.after) };
      next.set(input.path, { input, hideWhitespace, file, lines });
      return file;
    });
    previous.current = next;
    return {
      model: {
        files,
        totalFiles: files.length,
        totalAdditions: files.reduce((sum, file) => sum + file.additions, 0),
        totalDeletions: files.reduce((sum, file) => sum + file.deletions, 0),
      },
      rawFileLinesByPath: new Map([...next].map(([path, entry]) => [path, entry.lines])),
    };
  }, [inputs, hideWhitespace]);
}
