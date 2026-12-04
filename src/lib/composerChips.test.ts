import { describe, expect, it } from "vitest";
import {
  buildPastePreview,
  createPasteSnippetChip,
  deleteChipBeforeCaret,
  expandPasteChipsForSend,
  expandPasteChipToDraft,
  findComposerChips,
  formatPasteChipPlaceholder,
  removePasteChip,
  shouldConvertPasteToChip,
} from "./composerChips";

describe("composerChips (PRO-205)", () => {
  it("parses file mentions, slash commands, skills, and linked directories without altering text", () => {
    const text = "/review Check @src/components/chat/Composer.tsx and $tdd in @~/code/terminalx/terminalx-server/ ";
    const chips = findComposerChips(text, {
      commandNames: new Set(["review", "compact"]),
      skillNames: new Set(["tdd"]),
    });

    expect(chips.map((c) => ({ kind: c.kind, raw: c.raw, label: c.label, fullPath: c.fullPath }))).toEqual([
      { kind: "command", raw: "/review", label: "/review", fullPath: "Command: /review" },
      {
        kind: "file",
        raw: "@src/components/chat/Composer.tsx",
        label: "@chat/Composer.tsx",
        fullPath: "src/components/chat/Composer.tsx",
      },
      { kind: "skill", raw: "$tdd", label: "$tdd", fullPath: "Skill: tdd" },
      {
        kind: "dir",
        raw: "@~/code/terminalx/terminalx-server/",
        label: "Linked terminalx/terminalx-server/",
        fullPath: "~/code/terminalx/terminalx-server/",
      },
    ]);

    // Every chip's raw slice matches the exact substring of the plain text.
    for (const chip of chips) {
      expect(text.slice(chip.from, chip.to)).toBe(chip.raw);
    }
  });

  it("recognizes /add-dir <path> as a command + linked directory chip", () => {
    const text = "/add-dir ~/code/terminalx/terminalx-server ";
    const chips = findComposerChips(text, { commandNames: new Set(["add-dir"]) });
    expect(chips.map((c) => ({ kind: c.kind, raw: c.raw, fullPath: c.fullPath }))).toEqual([
      { kind: "command", raw: "/add-dir", fullPath: "/add-dir" },
      { kind: "dir", raw: "~/code/terminalx/terminalx-server", fullPath: "~/code/terminalx/terminalx-server" },
    ]);
  });

  it("recognizes slash commands whose source is skill as skill chips", () => {
    const text = "/deploy-app now";
    const chips = findComposerChips(text, { skillNames: new Set(["deploy-app"]) });
    expect(chips).toHaveLength(1);
    expect(chips[0].kind).toBe("skill");
    expect(chips[0].raw).toBe("/deploy-app");
  });

  it("keeps the token under the active caret as raw text so autocomplete stays live", () => {
    const text = "Look at @src/foo.ts";
    expect(findComposerChips(text, {}, text.length)).toEqual([]);
    expect(findComposerChips(text, {}, 0)).toHaveLength(1);
  });

  it("deletes a chip as a single atomic unit on Backspace immediately after it", () => {
    const text = "Fix @src/components/chat/Composer.tsx please";
    const afterChip = "Fix @src/components/chat/Composer.tsx".length;
    const result = deleteChipBeforeCaret(text, afterChip, afterChip);
    expect(result).toEqual({ text: "Fix  please", caret: 4 });
  });
});

describe("composerChips #thread and paste-as-chip (PRO-611)", () => {
  it("parses #thread inline chips alongside @file and $skill tokens", () => {
    const text = "Compare #PRO-611 and #thread-auth with @src/lib/composerChips.ts using $tdd ";
    const chips = findComposerChips(text, {
      skillNames: new Set(["tdd"]),
      threadLabels: { "thread-auth": "OAuth refresh loop" },
    });

    expect(chips.map((c) => ({ kind: c.kind, raw: c.raw, label: c.label, fullPath: c.fullPath }))).toEqual([
      { kind: "thread", raw: "#PRO-611", label: "#PRO-611", fullPath: "Thread: #PRO-611" },
      {
        kind: "thread",
        raw: "#thread-auth",
        label: "#thread-auth",
        fullPath: "Thread: OAuth refresh loop (#thread-auth)",
      },
      {
        kind: "file",
        raw: "@src/lib/composerChips.ts",
        label: "@lib/composerChips.ts",
        fullPath: "src/lib/composerChips.ts",
      },
      { kind: "skill", raw: "$tdd", label: "$tdd", fullPath: "Skill: tdd" },
    ]);
  });

  it("ignores Markdown headings, hex colors, and mid-word hashes", () => {
    const text = "# Heading\nColor #ff00aa and foo#bar stay plain ";
    expect(findComposerChips(text)).toEqual([]);
  });

  it("deletes a #thread chip atomically on Backspace", () => {
    const text = "Follow up on #PRO-611 today";
    const after = "Follow up on #PRO-611".length;
    expect(deleteChipBeforeCaret(text, after, after)).toEqual({
      text: "Follow up on  today",
      caret: 13,
    });
  });

  it("detects large pastes by character count or line count", () => {
    expect(shouldConvertPasteToChip("short text")).toBe(false);
    expect(shouldConvertPasteToChip("a".repeat(800))).toBe(true);
    expect(shouldConvertPasteToChip(Array.from({ length: 15 }, (_, i) => `line ${i}`).join("\n"))).toBe(true);
    expect(shouldConvertPasteToChip("hello", { minChars: 5 })).toBe(true);
  });

  it("creates, previews, expands, removes, and serializes paste snippet chips losslessly", () => {
    const lines = Array.from({ length: 20 }, (_, i) => `const row${i} = ${i};`).join("\n");
    const chip = createPasteSnippetChip(lines, { id: "paste-1", createdAt: "2026-12-03T00:00:00Z" });
    expect(chip.lineCount).toBe(20);
    expect(chip.charCount).toBe(lines.length);
    expect(chip.label).toContain("20 lines");
    expect(chip.preview).toContain("const row0 = 0;");
    expect(chip.preview.endsWith("…")).toBe(true);

    const placeholder = formatPasteChipPlaceholder(chip);
    const draftWithInline = `Review ${placeholder} carefully`;

    // Inline paste placeholder is parsed as a paste chip token when pasteChips context is provided.
    const tokens = findComposerChips(draftWithInline, { pasteChips: [chip] });
    expect(tokens).toHaveLength(1);
    expect(tokens[0].kind).toBe("paste");
    expect(tokens[0].raw).toBe("[[paste:paste-1]]");

    // Sending expands the placeholder into exact original content.
    expect(expandPasteChipsForSend(draftWithInline, [chip])).toBe(`Review ${lines} carefully`);

    // Trailing paste chips without an inline placeholder are appended cleanly on send.
    expect(expandPasteChipsForSend("Summarize this:", [chip])).toBe(`Summarize this:\n\n${lines}`);

    // Expanding back into the draft replaces the placeholder and drops the chip.
    const expanded = expandPasteChipToDraft(draftWithInline, [chip], chip.id);
    expect(expanded.chips).toEqual([]);
    expect(expanded.draft).toBe(`Review ${lines} carefully`);

    // Removing the chip cleans up any inline placeholder cleanly.
    const removed = removePasteChip(draftWithInline, [chip], chip.id);
    expect(removed.chips).toEqual([]);
    expect(removed.draft).toBe("Review carefully");

    // Preview bounds both lines and characters.
    expect(buildPastePreview("x".repeat(500), 6, 40)).toHaveLength(40);
  });
});
