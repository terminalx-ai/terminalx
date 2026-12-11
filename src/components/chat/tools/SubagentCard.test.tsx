import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SidechainTranscript } from "@/lib/api";
import type { ToolCall } from "@/lib/transcript";
import { SubagentCard } from "./SubagentCard";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), convertFileSrc: (p: string) => `asset://${p}` }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/browser", () => ({ openBrowserTab: vi.fn(), openBrowserPage: vi.fn(), focusBrowserPage: vi.fn() }));

afterEach(cleanup);

const timedOut = JSON.stringify({
  ok: false,
  action: "script",
  intent: "Retry loading the PR page",
  saved_to: "C:\\Users\\someone\\.gemini\\antigravity\\brain\\b15f8ee2-5363-4af9-9dba-63322c3ebccf\\outputs\\step_4.json",
  error: { code: "ACTION_FAILED", message: "page.goto(\"https://github.com/acme/app/pull/7\"): Navigation timeout of 10000ms exceeded" },
  has_screenshot: false,
});
const opened = JSON.stringify({ ok: true, action: "navigate", intent: "Open the PR", url: "https://github.com/acme/app/pull/7", has_screenshot: true });

function transcript(finalAnswer: string): SidechainTranscript {
  return {
    available: true,
    callId: "agent-1",
    durationMs: 21_000,
    toolCount: 3,
    steps: [
      { kind: "tool_call", callId: "s1", name: "browser", toolType: "other", title: "browser open", input: {}, output: opened, isError: false },
      { kind: "tool_call", callId: "s2", name: "browser", toolType: "other", title: "browser retry", input: {}, output: "```json\n" + timedOut + "\n```", isError: true },
      { kind: "tool_call", callId: "s3", name: "Read", toolType: "file_read", title: "Read notes.md", input: {}, output: "ok", isError: false },
    ],
    finalAnswer,
    rawLines: [],
  };
}

const call = (patch: Partial<ToolCall> = {}): ToolCall => ({
  callId: "agent-1",
  name: "Task",
  toolType: "subagent_spawn",
  seq: 1,
  input: { description: "PR 7 visual verifier", subagent_type: "browser" },
  result: { text: "done", isError: false },
  ...patch,
});

async function expand(answer: string, patch?: Partial<ToolCall>) {
  const loader = vi.fn().mockResolvedValue(transcript(answer));
  render(<SubagentCard call={call(patch)} sessionId="s" tabId="t" loadSubagentTranscript={loader} linkContext={{ sessionId: "s", cwd: "/repo" }} />);
  fireEvent.click(screen.getByRole("button", { name: /Expand subagent/ }));
  await waitFor(() => expect(screen.getAllByTestId("subagent-tool-step")).toHaveLength(3));
}

describe("SubagentCard step results", () => {
  it("shows browser steps as step rows and keeps other tool steps as they were", async () => {
    await expand("All done.");
    const steps = screen.getAllByTestId("subagent-tool-step");
    expect(within(steps[0]).getByTestId("step-result").getAttribute("data-ok")).toBe("true");
    expect(steps[0].textContent).toContain("Open page");
    expect(steps[0].textContent).toContain("github.com › acme/app/pull/7");
    expect(within(steps[1]).getByTestId("step-result").getAttribute("data-ok")).toBe("false");
    expect(steps[1].textContent).toContain("Timed out after 10 s");
    expect(steps[1].textContent).not.toContain("{");
    expect(within(steps[2]).queryByTestId("step-result")).toBeNull();
    expect(steps[2].textContent).toContain("Read");
  });

  it("shows a final answer that is a step result as a step row, not a JSON block", async () => {
    await expand("```json\n" + timedOut + "\n```");
    const answer = screen.getByTestId("subagent-answer");
    expect(within(answer).getByTestId("step-result")).toBeTruthy();
    expect(answer.querySelector("pre")).toBeNull();
    expect(answer.textContent).not.toContain("someone");
  });

  it("sums up a finished sub-agent: purpose, outcome and facts", async () => {
    await expand("```json\n" + timedOut + "\n```");
    const summary = screen.getByTestId("subagent-summary");
    expect(summary.textContent).toContain("PR 7 visual verifier");
    expect(within(summary).getByTestId("subagent-outcome").textContent).toBe("Failed");
    expect(within(summary).getByTestId("subagent-outcome").classList.contains("tx-pill-flat")).toBe(true);
    const facts = within(summary).getByTestId("subagent-facts").textContent;
    expect(facts).toContain("3 steps");
    expect(facts).toContain("1 failed");
    expect(facts).toContain("1 screenshot");
    expect(facts).toContain("1 page");
    expect(within(summary).getByRole("link", { name: "github.com/acme/app/pull/7" })).toBeTruthy();
  });

  it("says a sub-agent worked, or was stopped", async () => {
    await expand("All done.");
    expect(screen.getByTestId("subagent-outcome").textContent).toBe("Worked");
    cleanup();
    await expand("All done.", { result: undefined, abandoned: true });
    expect(screen.getByTestId("subagent-outcome").textContent).toBe("Stopped");
  });

  it("has no summary while the sub-agent still runs", async () => {
    await expand("", { result: undefined });
    expect(screen.queryByTestId("subagent-summary")).toBeNull();
  });
});
