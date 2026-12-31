/** What stays readable in the message box. The rest is counted, never dropped without a word. */
export const SELECTION_QUOTE_LIMIT = 4_000;

/** Selected text as a quote for the message box, under the place it was taken from. */
export function quoteSelection(text: string, place?: string): string {
  const whole = text.replace(/\r\n?/g, "\n").replace(/^\n+|\s+$/g, "");
  if (!whole) return "";
  let kept = whole;
  let rest = "";
  if (whole.length > SELECTION_QUOTE_LIMIT) {
    const cut = whole.lastIndexOf("\n", SELECTION_QUOTE_LIMIT);
    kept = whole.slice(0, cut > 0 ? cut : SELECTION_QUOTE_LIMIT);
    const lines = cut > 0 ? whole.slice(cut + 1).split("\n").length : 0;
    rest = lines ? `\n> … (${lines} more ${lines === 1 ? "line" : "lines"} not shown)` : "\n> … (the rest is not shown)";
  }
  const quote = kept.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n") + rest;
  return place ? `${place}:\n${quote}` : quote;
}

/** "src/app.ts, lines 12–18", or "src/app.ts, line 12". */
export function filePlace(path: string, from: number, to: number): string {
  return `${path}, ${from === to ? `line ${from}` : `lines ${from}–${to}`}`;
}
