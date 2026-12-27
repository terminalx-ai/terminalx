// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const app = readFileSync(new URL("./app.css", import.meta.url), "utf8");
const chat = readFileSync(new URL("../components/chat/Chat.tsx", import.meta.url), "utf8");

/** Status pills in the chat keep their fill and draw no outline; elsewhere they keep it. */
describe("flat status pills", () => {
  it("drops the outline with a rule that outranks the pill's own box-shadow", () => {
    const pill = app.indexOf(".tx-status-pill {");
    const flat = app.indexOf(".tx-status-pill.tx-pill-flat {");
    expect(pill).toBeGreaterThan(-1);
    expect(flat).toBeGreaterThan(pill);
    expect(app.slice(flat, app.indexOf("}", flat))).toMatch(/box-shadow:\s*none;/);
    // The shared pill still draws its outline everywhere else.
    expect(app.slice(pill, app.indexOf("}", pill))).toMatch(/box-shadow: inset 0 0 0 1px/);
  });

  it("says compacting and retrying in the chat as plain words, and flattens any pill it still draws", () => {
    expect(chat).toContain("{transcript.compacting && (");
    expect(chat).toContain("{transcript.retry && progressing && (");
    const pills = chat.match(/className="[^"]*tx-status-pill[^"]*"/g) ?? [];
    for (const pill of pills) expect(pill).toContain("tx-pill-flat");
  });
});
