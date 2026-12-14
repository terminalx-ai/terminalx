// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sidebar = readFileSync(new URL("./SessionSidebar.tsx", import.meta.url), "utf8");

/** The body of a component, from its declaration up to the next top-level declaration. */
function body(name: string): string {
  const start = sidebar.indexOf(`function ${name}(`);
  expect(start, name).toBeGreaterThan(-1);
  const end = sidebar.indexOf("\n}\n", start);
  return sidebar.slice(start, end);
}

describe("sidebar markers", () => {
  it("marks the merged-workspace clean-up line with a neutral dot, never the needs-you colour", () => {
    const line = body("CleanupLine");
    expect(line).toContain("Clean up");
    expect(line).not.toMatch(/bg-warning|text-warning/);
    expect(line).toMatch(/rounded-full bg-faint/);
  });

  it("draws a kept merged workspace's tick in a neutral colour, never the needs-you colour", () => {
    const glyph = body("BranchGlyph");
    expect(glyph).toContain('cleanup.phase === "kept"');
    expect(glyph).not.toMatch(/text-warning|bg-warning/);
    expect(glyph).toMatch(/"kept" \? "text-faint"/);
  });

  it("draws no unread dot on a session row", () => {
    expect(sidebar).not.toMatch(/aria-label="Unread"[^>]*rounded-full/);
  });

  it("calls an empty project's conversations sessions, whatever list it is in", () => {
    expect(sidebar).toContain('"No sessions in the main list"');
    expect(sidebar).not.toMatch(/No chats (yet|in the main list)|New chat in \$\{/);
  });
});
