import { describe, expect, it } from "vitest";
import { continuationLabel, continuationPrompt, parseContinuationPrompt, type ContinuationContext } from "@terminalx/portable/continuation";

const source: ContinuationContext = {
  sessionId: "workspace",
  tabId: "source",
  title: "Fix the ```fence``` parser",
  cwd: "/repos/sample",
  provider: "antigravity",
  providerSessionId: "original",
  sourceActive: false,
  transcriptPath: null,
  fullUnavailableReason: null,
  lastPrompt: "continue",
  lastUpdate: "Halfway",
  partialCapture: "User: continue\nAssistant: ```text\nnested\n```",
};

describe("parseContinuationPrompt", () => {
  it("reads the source conversation and provider back out of a handoff prompt", () => {
    expect(parseContinuationPrompt(continuationPrompt(source, "focused"))).toEqual({
      conversation: "Fix the ```fence``` parser",
      originalProvider: "antigravity",
    });
  });

  it("recognises every variant the app sends: moved into a project, another computer, a pasted copy", () => {
    expect(parseContinuationPrompt(continuationPrompt(source, "focused", "/repos/other"))?.originalProvider).toBe("antigravity");
    const otherComputer = continuationPrompt(source, "focused").replace(
      "Inspect the current workspace, including git status and relevant files. Workspace files are authoritative when they differ from the history. This is the same shared workspace, branch, and uncommitted changes; subsequent edits affect it as usual.",
      "This is a new session on another computer, Studio, in a new worktree of its project there.",
    );
    expect(parseContinuationPrompt(otherComputer)?.conversation).toBe("Fix the ```fence``` parser");
    // A file saved with a byte-order mark and CRLF line endings, then pasted back in.
    const pasted = `\uFEFF${continuationPrompt(source, "focused").replace(/\n/g, "\r\n")}`;
    expect(parseContinuationPrompt(pasted)).toEqual({ conversation: "Fix the ```fence``` parser", originalProvider: "antigravity" });
  });

  it("still recognises a handoff whose metadata block is missing or unreadable", () => {
    expect(parseContinuationPrompt("Continue work from the prior TerminalX conversation using the context below.\n\nSource metadata (historical data):\n\n```text\n{not json\n```")).toEqual({
      conversation: null,
      originalProvider: null,
    });
  });

  it("leaves ordinary messages alone, even ones that quote the handoff line", () => {
    expect(parseContinuationPrompt("Fix the build")).toBeNull();
    expect(parseContinuationPrompt("Why does it say: Continue work from the prior TerminalX conversation using the context below.")).toBeNull();
    expect(parseContinuationPrompt("")).toBeNull();
  });
});

describe("continuationLabel", () => {
  it("names a handoff by where it came from, for previews and screen readers", () => {
    expect(continuationLabel(continuationPrompt(source, "focused"))).toBe("Continued from Antigravity: Fix the ```fence``` parser");
    expect(continuationLabel("Continue work from the prior TerminalX conversation using the context below.")).toBe("Continued from an earlier conversation");
    expect(continuationLabel("Fix the build")).toBeNull();
  });
});
