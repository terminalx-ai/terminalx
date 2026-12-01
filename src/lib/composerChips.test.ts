import { describe, expect, it } from "vitest";
import { deleteChipBeforeCaret, findComposerChips } from "./composerChips";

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
