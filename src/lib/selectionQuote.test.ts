import { describe, expect, it } from "vitest";
import { filePlace, quoteSelection, SELECTION_QUOTE_LIMIT } from "./selectionQuote";

describe("quoteSelection", () => {
  it("quotes every line under the place it came from", () => {
    expect(quoteSelection("const a = 1;\n\nconst b = 2;\n", filePlace("src/app.ts", 12, 14))).toBe("src/app.ts, lines 12–14:\n> const a = 1;\n>\n> const b = 2;");
    expect(quoteSelection("  indented", filePlace("src/app.ts", 3, 3))).toBe("src/app.ts, line 3:\n>   indented");
    expect(quoteSelection("One reason.")).toBe("> One reason.");
  });

  it("gives nothing for blank text", () => {
    expect(quoteSelection(" \n ")).toBe("");
  });

  it("cuts a very long selection at a line and says how much is missing", () => {
    const lines = Array.from({ length: 600 }, (_, i) => `line ${i} `.padEnd(20, "x"));
    const quote = quoteSelection(lines.join("\n"));
    const shown = quote.split("\n").length - 1;
    expect(quote.length).toBeLessThan(SELECTION_QUOTE_LIMIT * 1.3);
    expect(quote.endsWith(`> … (${600 - shown} more lines not shown)`)).toBe(true);
    expect(quoteSelection("y".repeat(9_000)).endsWith("\n> … (the rest is not shown)")).toBe(true);
  });
});
