import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TurnBlock } from "../TurnBlock";
import { mcpServerBadgeInfo, parseMcpToolName } from "../mcp/mcpIcons";
import { isProgressUpdateTool, terminalxMcpToolName } from "./TerminalxMcpCards";
import type { Turn } from "@/lib/transcript";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  convertFileSrc: (p: string) => `asset://${p}`,
}));
vi.mock("@/lib/prefs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/prefs")>();
  return {
    ...actual,
    usePrefs: () => ({
      ...actual.getPrefs(),
      foldToolCalls: false,
      turnChanges: false,
      hideSycophanticOpener: false,
      transcriptLayout: "wide",
    }),
  };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("collapses repeated update_progress MCP calls into a single in-place ProgressCard per turn (PRO-229)", () => {
  const turn: Turn = {
    key: "turn-1",
    seq: 1,
    ts: "2026-11-28T14:31:00.000Z",
    live: true,
    toolCount: 3,
    editedFiles: 0,
    prompt: undefined,
    work: [
      {
        kind: "tool",
        key: "c1",
        call: {
          callId: "c1",
          name: "mcp__terminalx__update_progress",
          toolType: "mcp",
          seq: 1,
          input: { title: "Audit workspace", project: "raccoon", step: "Scanning diffs", step_index: 1, step_total: 3 },
          result: { text: JSON.stringify({ status: "running" }), isError: false },
        },
      },
      {
        kind: "tool",
        key: "c2",
        call: {
          callId: "c2",
          name: "mcp__terminalx__update_progress",
          toolType: "mcp",
          seq: 2,
          input: { title: "Audit workspace", project: "raccoon", step: "Checking comments", step_index: 2, step_total: 3 },
          result: { text: JSON.stringify({ status: "running" }), isError: false },
        },
      },
      {
        kind: "tool",
        key: "c3",
        call: {
          callId: "c3",
          name: "mcp__terminalx__update_progress",
          toolType: "mcp",
          seq: 3,
          input: { title: "Audit workspace", project: "raccoon", step: "All checks green", step_index: 3, step_total: 3, status: "done" },
          result: { text: JSON.stringify({ status: "done" }), isError: false },
        },
      },
    ],
  };

  render(
    <TooltipProvider>
      <TurnBlock turn={turn} stream={[]} working sessionId="s1" tabId="t1" cwd="/repo" />
    </TooltipProvider>,
  );

  const cards = screen.getAllByTestId("progress-card");
  expect(cards).toHaveLength(1);
  expect(screen.getByTestId("progress-title").textContent).toBe("Audit workspace");
  expect(screen.getByTestId("progress-project").textContent).toBe("raccoon");
  expect(screen.getByTestId("progress-step-text").textContent).toBe("All checks green");
  expect(screen.getByTestId("progress-step-counter").textContent).toBe("Step 3 of 3");
  expect(screen.getByTestId("progress-footer").textContent).toContain("Updated 3 times");
});

it("resolves common MCP server icons/letters and normalizes TerminalX tool names (PRO-229)", () => {
  expect(mcpServerBadgeInfo("terminalx", true)).toMatchObject({ letter: "TX", label: "TerminalX", known: true });
  expect(mcpServerBadgeInfo("github")).toMatchObject({ letter: "GH", label: "GitHub", known: true });
  expect(mcpServerBadgeInfo("linear")).toMatchObject({ letter: "LN", label: "Linear", known: true });
  expect(mcpServerBadgeInfo("sentry")).toMatchObject({ letter: "SN", label: "Sentry", known: true });
  expect(mcpServerBadgeInfo("postgres")).toMatchObject({ letter: "PG", label: "Postgres", known: true });
  expect(mcpServerBadgeInfo("slack")).toMatchObject({ letter: "SL", label: "Slack", known: true });
  expect(mcpServerBadgeInfo("notion")).toMatchObject({ letter: "NT", label: "Notion", known: true });
  expect(mcpServerBadgeInfo("playwright")).toMatchObject({ letter: "PW", label: "Playwright", known: true });
  expect(mcpServerBadgeInfo("figma")).toMatchObject({ letter: "FG", label: "Figma", known: true });
  expect(mcpServerBadgeInfo("github-enterprise")).toMatchObject({ letter: "GH", known: true });
  expect(mcpServerBadgeInfo("custom-search")).toMatchObject({ letter: "CS", known: false });

  expect(parseMcpToolName("mcp__linear__list_issues")).toEqual({ server: "linear", tool: "list_issues" });
  expect(parseMcpToolName("Bash")).toBeNull();

  expect(terminalxMcpToolName("mcp__terminalx__update_progress")).toBe("update_progress");
  expect(terminalxMcpToolName("terminalx__workspace_diff")).toBe("workspace_diff");
  expect(terminalxMcpToolName("terminalx.diff_comments")).toBe("diff_comments");
  expect(isProgressUpdateTool("mcp__terminalx__update_progress")).toBe(true);
  expect(isProgressUpdateTool("mcp__github__update_progress")).toBe(false);
});
