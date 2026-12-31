// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const app = readFileSync(new URL("./app.css", import.meta.url), "utf8");
const accessibility = readFileSync(new URL("./accessibility.css", import.meta.url), "utf8");
const chat = readFileSync(new URL("../components/chat/Chat.tsx", import.meta.url), "utf8");

/** Status pills are a tint of their tone, with no outline, here and everywhere; strong contrast draws one again. */
describe("flat status pills", () => {
  it("gives the pill a fill and no line around it", () => {
    const pill = app.indexOf(".tx-status-pill {");
    expect(pill).toBeGreaterThan(-1);
    const rule = app.slice(pill, app.indexOf("}", pill));
    expect(rule).toMatch(/background: var\(--pill-bg/);
    expect(rule).not.toMatch(/box-shadow|border:/);
  });

  it("draws the edge of pills, notices and quiet grounds again where strong contrast was asked for", () => {
    expect(accessibility).toMatch(/\[data-contrast="strong"\] :is\(\.tx-quiet, \.tx-notice, \.tx-needs-you, \.tx-status-pill\):not\(:focus-visible\),\s*\[data-contrast="strong"\] \.tx-search:not\(:focus-within\) \{\s*box-shadow: inset 0 0 0 1px/);
  });

  it("says compacting and retrying in the chat as plain words, and flattens any pill it still draws", () => {
    expect(chat).toContain("{transcript.compacting && (");
    expect(chat).toContain("{transcript.retry && progressing && (");
    const pills = chat.match(/className="[^"]*tx-status-pill[^"]*"/g) ?? [];
    for (const pill of pills) expect(pill).toContain("tx-pill-flat");
  });
});
