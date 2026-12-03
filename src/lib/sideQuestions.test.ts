import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import type { Turn } from "@/lib/transcript";
import {
  askSideQuestion,
  buildContextSnapshot,
  buildSideQuestionPrompt,
  clearSideQuestionThread,
  formatSideAnswerForDraft,
  getSideQuestionThread,
  openSideQuestionThread,
  refreshSideQuestionSnapshot,
  resetSideQuestionsForTest,
} from "./sideQuestions";

function makeTurn(seq: number, promptText: string, finalText: string): Turn {
  return {
    key: `turn-${seq}`,
    seq,
    ts: "2026-12-03T00:00:00Z",
    prompt: { text: promptText, ts: "2026-12-03T00:00:00Z", seq },
    work: [
      {
        kind: "tool",
        key: `tool-${seq}`,
        call: { callId: `c-${seq}`, name: "bash", toolType: "bash", input: { cmd: "ls" }, seq },
      },
      { kind: "text", key: `text-${seq}`, text: finalText, seq: seq + 1 },
    ],
    finalText,
    toolCount: 1,
    editedFiles: 0,
    live: false,
  };
}

beforeEach(() => {
  resetSideQuestionsForTest();
});

afterEach(() => {
  resetSideQuestionsForTest();
});

describe("sideQuestions (PRO-611)", () => {
  it("builds a bounded context snapshot respecting maxTurns and maxChars while stripping tool noise", () => {
    const turns = [
      makeTurn(1, "Old prompt 1", "Old answer 1"),
      makeTurn(2, "Middle prompt 2", "Middle answer 2"),
      makeTurn(3, "Latest prompt 3", "Latest answer 3"),
    ];

    const byTurns = buildContextSnapshot("sess-1", turns, { maxTurns: 2, maxChars: 1000 });
    expect(byTurns.sourceTurnCount).toBe(3);
    expect(byTurns.includedTurnCount).toBe(2);
    expect(byTurns.truncated).toBe(true);
    expect(byTurns.turns.map((t) => t.text)).toEqual([
      "Middle prompt 2",
      "Middle answer 2",
      "Latest prompt 3",
      "Latest answer 3",
    ]);

    const byChars = buildContextSnapshot("sess-1", turns, { maxTurns: 6, maxChars: 40 });
    expect(byChars.totalChars).toBeLessThanOrEqual(40);
    expect(byChars.truncated).toBe(true);
    expect(byChars.turns.length).toBeGreaterThan(0);
  });

  it("runs ephemeral side questions without mutating main turns and supports answer insertion formatting", async () => {
    const turns = [makeTurn(1, "Refactor auth token broker", "Updated token broker with singleflight lock.")];
    const turnsBefore = JSON.stringify(turns);

    const responder = vi.fn(async ({ prompt }: { prompt: string }) => {
      expect(prompt).toContain("Refactor auth token broker");
      expect(prompt).toContain("Do not modify files");
      return "Yes, the singleflight lock prevents concurrent refresh races.";
    });

    const reply = await askSideQuestion("sess-1", "Does this prevent double refresh?", responder, turns);
    expect(reply?.role).toBe("assistant");
    expect(reply?.text).toBe("Yes, the singleflight lock prevents concurrent refresh races.");

    const thread = getSideQuestionThread("sess-1");
    expect(thread?.status).toBe("idle");
    expect(thread?.messages).toHaveLength(2);
    // Main turns untouched.
    expect(JSON.stringify(turns)).toBe(turnsBefore);

    // Follow-up side question includes prior side-question exchange in prompt.
    const followUpPrompt = buildSideQuestionPrompt(thread!, "What about expiry jitter?");
    expect(followUpPrompt).toContain("### Prior Side-Question Exchange");
    expect(followUpPrompt).toContain("Does this prevent double refresh?");

    // Format answer cleanly into empty or existing draft.
    expect(formatSideAnswerForDraft("Use jitter of 30s.", "")).toBe("Use jitter of 30s.");
    expect(formatSideAnswerForDraft("Use jitter of 30s.", "Also check retries.")).toBe(
      "Also check retries.\n\nUse jitter of 30s.",
    );
  });

  it("handles responder errors cleanly and drops stale responses if cleared mid-flight", async () => {
    const failing = vi.fn(async () => {
      throw new Error("Offline model");
    });
    const res = await askSideQuestion("sess-err", "Quick check?", failing, []);
    expect(res).toBeNull();
    expect(getSideQuestionThread("sess-err")?.status).toBe("error");
    expect(getSideQuestionThread("sess-err")?.error).toBe("Offline model");

    // Stale reply ignored if thread cleared before promise resolves.
    let resolveDeferred!: (value: string) => void;
    const deferred = new Promise<string>((resolve) => {
      resolveDeferred = resolve;
    });
    const pending = askSideQuestion("sess-stale", "Still around?", () => deferred, []);
    clearSideQuestionThread("sess-stale");
    resolveDeferred("Late answer");
    expect(await pending).toBeNull();
    expect(getSideQuestionThread("sess-stale")).toBeNull();

    // Snapshot refresh updates context without dropping thread.
    openSideQuestionThread("sess-refresh", []);
    expect(getSideQuestionThread("sess-refresh")?.snapshot.includedTurnCount).toBe(0);
    refreshSideQuestionSnapshot("sess-refresh", [makeTurn(1, "Hi", "Hello")]);
    expect(getSideQuestionThread("sess-refresh")?.snapshot.includedTurnCount).toBe(1);
  });
});
