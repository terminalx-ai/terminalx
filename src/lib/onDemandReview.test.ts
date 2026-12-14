import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDraft, setDraft } from "@/lib/drafts";
import { setPrefs } from "@/lib/prefs";

const { addTab, send } = vi.hoisted(() => ({
  addTab: vi.fn(),
  send: vi.fn(),
}));

vi.mock("@/lib/sessions", () => ({ addTab }));
vi.mock("@/lib/api", () => ({ agent: { send } }));

const {
  buildReviewPrompt,
  focusAdjacentComment,
  getReviewModel,
  resolveReviewModel,
  setReviewModel,
  startOnDemandReview,
} = await import("./onDemandReview");

beforeEach(() => {
  localStorage.clear();
  setPrefs({
    reviewModel: null,
    favourites: [],
    favouriteSlots: [],
    favouriteModelSlots: [null, null, null, null, null],
    lastAgent: "claude",
    lastModel: { claude: "sonnet" },
    lastEffort: {},
    lastMode: "ask",
    actionPrompts: {},
  });
  addTab.mockReset();
  send.mockReset();
});

describe("on-demand review (PRO-242)", () => {
  it("builds a prompt naming the active diff scope, git command, changed files, and personal review prompt", () => {
    const prompt = buildReviewPrompt({
      scopeLabel: "All changes",
      scope: "all",
      base: "abc1234",
      head: "def5678",
      target: "main",
      files: [
        { path: "src/app.ts", status: "modified", additions: 12, deletions: 4 },
        { path: "src/new.ts", status: "added", additions: 25, deletions: 0 },
      ],
      customInstructions: "Pay special attention to error handling.",
    });

    expect(prompt).toContain("All changes against main");
    expect(prompt).toContain("(2 files)");
    expect(prompt).toContain("git diff abc1234..def5678");
    expect(prompt).toContain("src/app.ts [modified] (+12/-4)");
    expect(prompt).toContain("src/new.ts [added] (+25/-0)");
    expect(prompt).toContain("Pay special attention to error handling.");
  });

  it("persists reviewModel and falls back to default model when unset", () => {
    expect(getReviewModel()).toBeNull();
    expect(resolveReviewModel()).toEqual({ agent: "claude", model: "sonnet", effort: null });

    setReviewModel({ agent: "codex", model: "gpt-5.6-sol", effort: "high" });
    expect(getReviewModel()).toEqual({ agent: "codex", model: "gpt-5.6-sol", effort: "high" });
    expect(resolveReviewModel()).toEqual({ agent: "codex", model: "gpt-5.6-sol", effort: "high" });

    setReviewModel(null);
    expect(getReviewModel()).toBeNull();
  });

  it("follows the new-chat default even when an unrelated model was starred first", () => {
    setPrefs({
      favourites: [{ provider: "claude", model: "opus", effort: null, fast: false }],
      lastAgent: "codex",
      lastModel: { codex: "gpt-6-astra" },
    });
    expect(resolveReviewModel()).toEqual({ agent: "codex", model: "gpt-6-astra", effort: null });
    setPrefs({ favouriteSlots: [{ agent: "pi", model: "", effort: "high", mode: null, fast: false }] });
    expect(resolveReviewModel()).toEqual({ agent: "pi", model: "", effort: "high" });
  });

  it("opens one reviewer tab and sends immediately by default", async () => {
    addTab.mockResolvedValue({ id: "tab-rev-1" });
    send.mockResolvedValue(undefined);
    setReviewModel({ agent: "claude", model: "opus", effort: "high" });

    const result = await startOnDemandReview({
      sessionId: "sess-1",
      context: {
        scopeLabel: "Uncommitted changes",
        scope: "uncommitted",
        files: [{ path: "src/slug.ts", status: "modified", additions: 3, deletions: 1 }],
      },
    });

    expect(addTab).toHaveBeenCalledTimes(1);
    expect(addTab).toHaveBeenCalledWith("sess-1", "claude", "opus", "high", "ask");
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith("sess-1", "tab-rev-1", result.prompt);
    expect(result.prompt).toContain("Uncommitted changes");
  });

  it("puts the prompt in the composer draft when editBeforeSending is true", async () => {
    addTab.mockResolvedValue({ id: "tab-rev-edit" });
    setDraft("tab-rev-edit", "");

    const result = await startOnDemandReview({
      sessionId: "sess-1",
      editBeforeSending: true,
      context: {
        scopeLabel: "All changes",
        scope: "all",
        target: "main",
        files: [{ path: "src/a.ts", status: "modified", additions: 1, deletions: 0 }],
      },
    });

    expect(addTab).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(getDraft("tab-rev-edit")).toBe(result.prompt);
  });

  it("cycles focus across rendered review comments and GitHub review threads", () => {
    const host = document.createElement("div");
    const c1 = document.createElement("article");
    c1.dataset.reviewComment = "c1";
    c1.tabIndex = -1;
    const c2 = document.createElement("article");
    c2.dataset.reviewThread = "t1";
    c2.tabIndex = -1;
    host.append(c1, c2);
    document.body.append(host);

    expect(focusAdjacentComment(host, 1)).toBe(true);
    expect(document.activeElement).toBe(c1);
    expect(focusAdjacentComment(host, 1)).toBe(true);
    expect(document.activeElement).toBe(c2);
    expect(focusAdjacentComment(host, -1)).toBe(true);
    expect(document.activeElement).toBe(c1);

    host.remove();
  });
});
