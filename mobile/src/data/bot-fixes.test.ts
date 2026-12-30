import { describe, expect, it } from "vitest";
import {
  botFixStateDisplay,
  normalizeBotFixState,
  partitionBotFixes,
  readBotFix,
  readBotFixesPayload,
  type BotFix,
} from "./bot-fixes";

describe("bot fixes parsing and state labels", () => {
  it("normalizes wire fix states and preserves unknown future states", () => {
    expect(normalizeBotFixState("needsYou")).toBe("needsYou");
    expect(normalizeBotFixState("needs_you")).toBe("needsYou");
    expect(normalizeBotFixState("inReview")).toBe("inReview");
    expect(normalizeBotFixState("in_review")).toBe("inReview");
    expect(normalizeBotFixState("readyToReview")).toBe("readyToReview");
    expect(normalizeBotFixState("ready_to_review")).toBe("readyToReview");
    expect(normalizeBotFixState("applied")).toBe("applied");
    expect(normalizeBotFixState("merged")).toBe("applied");
    expect(normalizeBotFixState("dismissed")).toBe("dismissed");
    expect(normalizeBotFixState("queuedForCanary")).toBe("queuedForCanary");
  });

  it("maps fix states to plain StateWord labels and semantic tones", () => {
    expect(botFixStateDisplay("needsYou")).toEqual({ label: "Needs you", tone: "attention" });
    expect(botFixStateDisplay("inReview")).toEqual({ label: "In review", tone: "neutral" });
    expect(botFixStateDisplay("readyToReview")).toEqual({ label: "Ready to review", tone: "attention" });
    expect(botFixStateDisplay("applied")).toEqual({ label: "Applied", tone: "done" });
    expect(botFixStateDisplay("queuedForCanary")).toEqual({ label: "queuedForCanary", tone: "neutral" });
  });

  it("reads camelCase and snake_case fix records and ignores malformed entries", () => {
    const parsed = readBotFixesPayload({
      fixes: [
        {
          id: "fix-1",
          bot_id: "b1",
          bot_name: "Atlas",
          title: "Avoid null crash in auth refresh",
          why: "Guards expired refresh tokens before parsing.",
          state: "needs_you",
          pr: { number: 412, url: "https://github.com/acme/app/pull/412" },
          updated_at: "2026-12-30T11:40:00Z",
        },
        {
          number: 2,
          title: "Tighten retry jitter",
          summary: "Prevents thundering herd on reconnect.",
          state: "inReview",
          prUrl: "https://github.com/acme/app/pull/413",
          prNumber: 413,
        },
        {
          id: "fix-rust",
          title: "Cache target directory",
          summary: "Avoid cold cargo rebuilds.",
          project: "terminalx",
          bots: ["Atlas", "Sentry"],
          occurrences: 4,
          minutesLost: 16,
          state: "needs_you",
          diffPreview: "+CARGO_TARGET_DIR=shared",
          filesChanged: ["scripts/worktree.sh"],
        },
        { bad: true },
        null,
      ],
      appliedCount: 5,
    });

    expect(parsed.fixes).toHaveLength(3);
    expect(parsed.fixes[2]).toMatchObject({
      id: "fix-rust",
      botName: "Atlas",
      bots: ["Atlas", "Sentry"],
      project: "terminalx",
      repo: "terminalx",
      occurrences: 4,
      minutesLost: 16,
      diffPreview: "+CARGO_TARGET_DIR=shared",
      filesChanged: ["scripts/worktree.sh"],
    });
    expect(parsed.fixes[0]).toMatchObject({
      id: "fix-1",
      botId: "b1",
      botName: "Atlas",
      title: "Avoid null crash in auth refresh",
      summary: "Guards expired refresh tokens before parsing.",
      state: "needsYou",
      prUrl: "https://github.com/acme/app/pull/412",
      prNumber: 412,
      updatedAt: "2026-12-30T11:40:00Z",
    });
    expect(parsed.fixes[1]).toMatchObject({
      id: "2",
      title: "Tighten retry jitter",
      state: "inReview",
      prUrl: "https://github.com/acme/app/pull/413",
      prNumber: 413,
    });
    expect(parsed.appliedCount).toBe(5);
    expect(readBotFix({ title: "" })).toBeNull();
  });

  it("partitions fixes into a single Needs you item, Suggested rows, and Applied count", () => {
    const fixes: BotFix[] = [
      { id: "f1", title: "Fix flaky CI lock", state: "needsYou", prUrl: "https://github.com/acme/app/pull/10" },
      { id: "f2", title: "Fix race in queue", state: "needsYou", prUrl: "https://github.com/acme/app/pull/11" },
      { id: "f3", title: "Trim unused cache entries", state: "inReview" },
      { id: "f4", title: "Guard offline reconnect", state: "readyToReview", prUrl: "https://github.com/acme/app/pull/12" },
      { id: "f5", title: "Already merged fix", state: "applied" },
      { id: "f6", title: "Dismissed fix", state: "dismissed" },
    ];

    const view = partitionBotFixes(fixes);
    expect(view.needsYou?.id).toBe("f1");
    expect(view.moreNeedsYou.map((f) => f.id)).toEqual(["f2"]);
    expect(view.suggested.map((f) => f.id)).toEqual(["f3", "f4"]);
    expect(view.appliedCount).toBe(1);

    const withExplicitCount = partitionBotFixes(fixes, 7);
    expect(withExplicitCount.appliedCount).toBe(7);
  });
});
