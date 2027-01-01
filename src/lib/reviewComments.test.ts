import { beforeEach, describe, expect, it, vi } from "vitest";
const { invoke } = vi.hoisted(() => ({ invoke: vi.fn(async () => []) }));
vi.mock("@/lib/api", () => ({ invoke }));
import { addReviewsToChat, ANSWER_HINT, captureReviewSend, markReviewsSent, moveReviewRanges, pendingReviewCount, pendingReviews, removeReviewFromChat, restoreReviewSend, reviewDraft, reviewEntry, type ReviewComment } from "./reviewComments";
import { getDraft, setDraft } from "./drafts";
const comment = (props: Partial<ReviewComment> = {}): ReviewComment => ({ id: "c1", revision: 1, path: "src/a.ts", side: "after", startLine: 2, endLine: 3, lineText: "const old = 1;\nold++;", note: "Rename old.\nKeep the increment.", sent: false, outdated: false, ...props });
beforeEach(() => { invoke.mockClear(); setDraft("tab", ""); });

describe("review draft", () => {
  it("includes reviewer attribution and sends the shared record's revision", async () => {
    const agent = comment({ author: { kind: "agent", role: "reviewer", sessionId: "review", tabId: "review-tab", name: "Reviewer" } });
    addReviewsToChat("local:/repo", "tab", [agent]);
    expect(getDraft("tab")).toContain("src/a.ts:2-3 (after)\nReviewer agent: Reviewer\n> const old = 1;");
    await markReviewsSent(captureReviewSend("tab", getDraft("tab")));
    expect(invoke).toHaveBeenCalledWith("review_comments", { workspace: "local:/repo", action: { type: "sent", comments: [{ id: "c1", revision: 1 }] } });
  });
  it("quotes every original line, identifies side and range, and retains literal note text", () => {
    expect(reviewDraft([comment()])).toBe("src/a.ts:2-3 (after)\n> const old = 1;\n> old++;\n\nRename old.\nKeep the increment.");
    expect(reviewEntry(comment({ side: "before", base: "abcdef1234567890", startLine: 3, outdated: true, lineText: "`</script>`" }))).toContain("src/a.ts:3 (before at abcdef123456, outdated)\n> `</script>`");
  });
  it("includes every unsent comment in file and line order without changing the input", () => {
    const comments = [comment({ id: "z", path: "z.ts" }), comment({ id: "a2", startLine: 20, endLine: 20 }), comment({ id: "sent", sent: true }), comment({ id: "a1", outdated: true })];
    const text = reviewDraft(comments);
    expect(text.indexOf("src/a.ts:2-3")).toBeLessThan(text.indexOf("src/a.ts:20"));
    expect(text.indexOf("src/a.ts:20")).toBeLessThan(text.indexOf("z.ts:2-3"));
    expect(text.match(/Rename old/g)).toHaveLength(3);
    expect(comments[0].id).toBe("z");
  });
  it("appends to existing prose, deduplicates repeated Add, and only marks after success", async () => {
    setDraft("tab", "Please also run tests.");
    addReviewsToChat("w", "tab", [comment()]);
    addReviewsToChat("w", "tab", [comment()]);
    const text = getDraft("tab");
    expect(text).toBe(`Please also run tests.\n\n${reviewEntry(comment())}`);
    const receipts = captureReviewSend("tab", text);
    expect(receipts).toHaveLength(1);
    expect(invoke).not.toHaveBeenCalled();
    setDraft("tab", "");
    await markReviewsSent(receipts);
    expect(invoke).toHaveBeenCalledWith("review_comments", { workspace: "w", action: { type: "sent", comments: [{ id: "c1", revision: 1 }] } });
  });
  it("follows note edits and prefix edits, but not a removed entry", () => {
    addReviewsToChat("w", "tab", [comment(), comment({ id: "c2", path: "z.ts" })]);
    setDraft("tab", `A prefix.\n${getDraft("tab").replace("Rename old.", "Use a descriptive name.")}`);
    expect(captureReviewSend("tab", getDraft("tab")).map((c) => c.id)).toEqual(["c1", "c2"]);
    setDraft("tab", getDraft("tab").split("\n\nz.ts:")[0]);
    expect(captureReviewSend("tab", getDraft("tab")).map((c) => c.id)).toEqual(["c1"]);
    setDraft("tab", "different request");
    expect(captureReviewSend("tab", getDraft("tab"))).toEqual([]);
  });
  it("restores receipt ownership on a failed send without marking anything", () => {
    addReviewsToChat("w", "tab", [comment()]);
    const text = getDraft("tab");
    const receipts = captureReviewSend("tab", text);
    setDraft("tab", "");
    setDraft("tab", `${text}\n\nnew draft`);
    restoreReviewSend("tab", text, receipts);
    expect(captureReviewSend("tab", getDraft("tab"))).toHaveLength(1);
    expect(invoke).not.toHaveBeenCalled();
  });
  it("keeps receipts scoped to workspace and tab, including identical comment IDs", async () => {
    setDraft("other", "");
    addReviewsToChat("one", "tab", [comment()]);
    addReviewsToChat("two", "other", [comment()]);
    await markReviewsSent(captureReviewSend("tab", getDraft("tab")));
    expect(invoke.mock.calls.map((c) => (c as unknown as [string, { workspace: string }])[1].workspace)).toEqual(["one"]);
  });
  it("keeps trimmed sends and drops a replaced location sharing the same prefix", () => {
    setDraft("tab", "  ");
    addReviewsToChat("w", "tab", [comment()]);
    setDraft("tab", getDraft("tab") + "  ");
    expect(captureReviewSend("tab", getDraft("tab").trim())).toHaveLength(1);
    setDraft("tab", "  src/other.ts:10 (after)\n> different\n\nA new request  ");
    expect(captureReviewSend("tab", getDraft("tab").trim())).toHaveLength(0);
  });
  it("shifts ranges at an insertion boundary and removes a whole replacement", () => {
    const entry = { id: "id", revision: 1, workspace: "w", from: 3, to: 6 };
    expect(moveReviewRanges("abcDEF", "abcXDEF", [entry])[0]).toMatchObject({ from: 4, to: 7 });
    expect(moveReviewRanges("abcDEF", "abcXYZ", [entry])).toEqual([]);
  });
});

it("caps long quotes by lines and characters while retaining the location and note", () => {
  const long = reviewEntry(comment({ lineText: Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n") }));
  expect(long).toContain("> line 19\n> … (30 more lines omitted)");
  expect(long).not.toContain("> line 20");
  const minified = reviewEntry(comment({ lineText: "x".repeat(100000) }));
  expect(minified.length).toBeLessThan(4200);
  expect(minified).toContain("remaining text omitted");
  expect(minified).toContain("Rename old.");
});

describe("answers under a comment", () => {
  const a = comment({ id: "0198aaaa-0000-7000-8000-00003f2a91c0" });
  const b = comment({ id: "0198aaaa-0000-7000-8000-00005b6c7d8e", path: "src/b.ts" });

  it("names each comment for the agent and says once, at the end, how to answer", () => {
    setDraft("tab", "Please look.");
    addReviewsToChat("local:/repo", "tab", [a], "session");
    addReviewsToChat("local:/repo", "tab", [b], "session");
    const text = getDraft("tab");
    expect(text).toContain("src/a.ts:2-3 (after) · note 3f2a91c0\n");
    expect(text).toContain("src/b.ts:2-3 (after) · note 5b6c7d8e\n");
    expect(text.split(ANSWER_HINT)).toHaveLength(2);
    expect(text.endsWith(ANSWER_HINT)).toBe(true);
    for (const e of pendingReviews("tab", text)) expect(text.slice(e.from, e.to)).toBe(reviewEntry(e.id === a.id ? a : b, true));
  });

  it("marks them as sent to that chat", async () => {
    addReviewsToChat("local:/repo", "tab", [a, b], "session");
    await markReviewsSent(captureReviewSend("tab", getDraft("tab")));
    expect(invoke).toHaveBeenCalledWith("review_comments", { workspace: "local:/repo", action: { type: "sent", comments: [{ id: a.id, revision: 1 }, { id: b.id, revision: 1 }], to: { sessionId: "session", tabId: "tab" } } });
  });

  it("takes the line away with the last comment, and leaves what was typed", () => {
    setDraft("tab", "Please look.");
    addReviewsToChat("local:/repo", "tab", [a, b], "session");
    removeReviewFromChat("tab", pendingReviews("tab", getDraft("tab"))[0]);
    expect(getDraft("tab").endsWith(ANSWER_HINT)).toBe(true);
    removeReviewFromChat("tab", pendingReviews("tab", getDraft("tab"))[0]);
    expect(getDraft("tab")).toBe("Please look.");
  });

  it("asks for no answers where no agent could give one, nor to a reviewer agent's comment", () => {
    addReviewsToChat("cloud:org:workspace", "tab", [a], "session");
    expect(getDraft("tab")).toBe(reviewEntry(a));
    setDraft("tab", "");
    addReviewsToChat("local:/repo", "tab", [comment({ author: { kind: "agent", role: "reviewer", name: "Reviewer" } })], "session");
    expect(getDraft("tab")).not.toContain("note ");
    expect(getDraft("tab")).not.toContain(ANSWER_HINT);
  });
});

describe("ready to send (PRO-392)", () => {
  it("counts the comments the composer draft still carries", () => {
    setDraft("ready", "");
    addReviewsToChat("local:/repo", "ready", [comment({ id: "a" }), comment({ id: "b", path: "src/b.ts" })]);
    expect(pendingReviewCount("ready", getDraft("ready"))).toBe(2);
    const text = getDraft("ready");
    const second = text.indexOf("src/b.ts");
    setDraft("ready", text.slice(0, second).trimEnd());
    expect(pendingReviewCount("ready", getDraft("ready"))).toBe(1);
    setDraft("ready", "");
    expect(pendingReviewCount("ready", "")).toBe(0);
  });

  const three = () => {
    setDraft("tab", "Before.");
    addReviewsToChat("w", "tab", [comment({ id: "a" }), comment({ id: "b", path: "src/b.ts" }), comment({ id: "c", path: "src/c.ts" })]);
  };

  it("takes one comment out and leaves the others and every typed word", () => {
    three();
    const [, , last] = pendingReviews("tab", getDraft("tab"));
    setDraft("tab", `${getDraft("tab").slice(0, last.from)}Between.\n\n${getDraft("tab").slice(last.from)}`);
    setDraft("tab", `${getDraft("tab")}\n\nAfter.`);
    const second = pendingReviews("tab", getDraft("tab"))[1];
    expect(second.id).toBe("b");
    removeReviewFromChat("tab", second);
    const text = getDraft("tab");
    expect(text).toBe(`Before.\n\n${reviewEntry(comment())}\n\nBetween.\n\n${reviewEntry(comment({ path: "src/c.ts" }))}\n\nAfter.`);
    expect(captureReviewSend("tab", text).map((c) => c.id)).toEqual(["a", "c"]);
    for (const e of pendingReviews("tab", text)) expect(text.slice(e.from, e.to)).toBe(reviewEntry(comment({ path: `src/${e.id}.ts` })));
  });

  it("empties the draft with its last comment, and leaves no blank lines behind", () => {
    addReviewsToChat("w", "tab", [comment()]);
    removeReviewFromChat("tab", pendingReviews("tab", getDraft("tab"))[0]);
    expect(getDraft("tab")).toBe("");
    three();
    removeReviewFromChat("tab", pendingReviews("tab", getDraft("tab"))[2]);
    expect(getDraft("tab").endsWith("Keep the increment.")).toBe(true);
  });

  it("knows which comment was deleted by hand when its neighbour begins alike", () => {
    three();
    const text = getDraft("tab");
    const [, b, c] = pendingReviews("tab", text);
    setDraft("tab", text.slice(0, b.from) + text.slice(c.from));
    expect(captureReviewSend("tab", getDraft("tab")).map((e) => e.id)).toEqual(["a", "c"]);
  });
});
