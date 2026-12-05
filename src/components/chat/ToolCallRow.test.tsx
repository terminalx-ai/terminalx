import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ToolCallRow, ToolGroupRow } from "./ToolCallRow";
import type { ToolCall, Turn } from "@/lib/transcript";
import { TurnChanges } from "./TurnChanges";
import { turnFileChanges } from "@/lib/turnChanges";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(cleanup);

it("counts an apply_patch edit from its patch body, matching its file chip", () => {
  const call: ToolCall = {
    callId: "patch", name: "apply_patch", toolType: "file_edit", input: {}, seq: 2,
    edits: [{ path: "/repo/app.ts", kind: "update", unified: "@@\n-old\n" + Array.from({ length: 24 }, (_, i) => `+line ${i}`).join("\n") }],
    result: { text: "Success", isError: false },
  };
  const { container } = render(<ToolCallRow call={call} cwd="/repo" />);
  expect(container.textContent).toContain("+24 −1");
  const turn: Turn = { key: "turn", seq: 1, ts: "2026-11-05T12:00:00Z", work: [{ kind: "tool", key: "patch", call }], live: false, toolCount: 1, editedFiles: 1 };
  render(<TurnChanges changes={turnFileChanges(turn)} cwd="/repo" />);
  expect(screen.getByTestId("turn-changes").textContent).toBe("app.ts+24 −1");
});

it("adds counts across files and hunks without counting patch headers or context", () => {
  const call: ToolCall = {
    callId: "patch", name: "apply_patch", toolType: "file_edit", input: {}, seq: 2,
    edits: [
      { path: "/repo/app.ts", kind: "update", unified: "--- a/app.ts\n+++ b/app.ts\n@@ -1,2 +1,2 @@\n context\n-old\n+new\n@@ -20 +20,2 @@\n-other\n+one\n+two\n" },
      { path: "/repo/new.ts", kind: "create", unified: "+first\n+second\n" },
      { path: "/repo/old.ts", kind: "delete", unified: "-gone\n" },
    ],
    result: { text: "Success", isError: false },
  };
  const { container } = render(<ToolCallRow call={call} />);
  expect(container.textContent).toContain("+5 −3");
});

it("counts only changed lines in old/new text edits, matching file chips", () => {
  const call: ToolCall = {
    callId: "edit", name: "Edit", toolType: "file_edit", input: {}, seq: 2,
    edits: [{ path: "/repo/app.ts", kind: "update", oldText: "context\nold\nend\n", newText: "context\nnew\nextra\nend\n" }],
    result: { text: "Success", isError: false },
  };
  const { container } = render(<ToolCallRow call={call} />);
  expect(container.textContent).toContain("+2 −1");
});

it("counts and displays increment/decrement statements and Markdown separators as patch content", () => {
  const call: ToolCall = {
    callId: "patch", name: "apply_patch", toolType: "file_edit", input: {}, seq: 2,
    edits: [{ path: "/repo/app.ts", kind: "update", unified: "--- a/app.ts\n+++ b/app.ts\n@@ -1,2 +1 @@\n---counter;\n----\n+++counter;\n" }],
    result: { text: "Success", isError: false },
  };
  const { container } = render(<ToolCallRow call={call} defaultOpen />);
  expect(container.textContent).toContain("+1 −2");
  expect(screen.queryByTestId("diff-block")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show diff" }));
  expect(screen.getByText("--counter;")).toBeDefined();
  expect(screen.getByText("++counter;")).toBeDefined();
  expect(screen.getByText("---")).toBeDefined();
  const turn: Turn = { key: "turn", seq: 1, ts: "2026-11-05T12:00:00Z", work: [{ kind: "tool", key: "patch", call }], live: false, toolCount: 1, editedFiles: 1 };
  render(<TurnChanges changes={turnFileChanges(turn)} cwd="/repo" />);
  expect(screen.getByTestId("turn-changes").textContent).toBe("app.ts+1 −2");
});

// PRO-378: what each kind of row says after its target.
import { cleanShellCommandLabel, commitLine, shellCommandParts, exitCodeOf, gitStep, humanizeStreamingTool, readLineCount, searchCounts, stepDuration, toolVerb } from "./ToolCallRow";
import { DiffBlock, UnifiedBlock, removedFirst, snippetStart, unifiedRows } from "./DiffBlock";
import { fireEvent } from "@testing-library/react";

it("names git steps and reads a commit's hash and message", () => {
  expect(gitStep("git commit -am 'x'")?.done).toBe("Committed");
  expect(gitStep("git push -u origin main")?.running).toBe("Pushing");
  expect(gitStep("git status && git commit")).toBeNull();
  expect(commitLine("[raccoon/make-slugify ede0b4d] Make slugify collapse\n 2 files changed")).toBe("ede0b4d Make slugify collapse");
  expect(commitLine("[main (root-commit) 1a2b3c4] First")).toBe("1a2b3c4 First");
});

it("counts what a search found and the lines a read returned", () => {
  expect(searchCounts("a.rs:88: x\na.rs:90: x\nb.rs:4: x")).toBe("3 matches in 2 files");
  expect(searchCounts("Found 3 files\na\nb\nc")).toBe("3 files");
  expect(searchCounts("No files found")).toBe("no matches");
  expect(searchCounts("a\nb")).toBeNull();
  expect(readLineCount("     1→a\n     2→b\n     3→")).toBe(3);
  expect(readLineCount("plain\ntext\n")).toBe(2);
});

it("says a command's exit status and run time", () => {
  const call = (result: ToolCall["result"]): ToolCall => ({ callId: "c", name: "Bash", toolType: "shell", input: { command: "make" }, seq: 1, result, startedTs: "2026-11-16T10:00:00.000Z", endedTs: "2026-11-16T10:00:01.400Z" });
  expect(exitCodeOf(call({ text: "ok", isError: false }))).toBe(0);
  expect(exitCodeOf(call({ text: "Exit code 2\nboom", isError: true }))).toBe(2);
  expect(exitCodeOf(call({ text: "", isError: false, exitCode: 3 }))).toBe(3);
  expect(stepDuration(1400)).toBe("1.4s");
  expect(stepDuration(18_000)).toBe("18s");
  render(<ToolCallRow call={call({ text: "ok", isError: false })} />);
  expect(screen.getByTestId("tool-exit").textContent).toBe("exit 0 · 1.4s");
});

it("leaves a zero side out of an edit's counts, keeps its diff hidden behind Show diff, and shows no result box", () => {
  const call: ToolCall = { callId: "w", name: "Write", toolType: "file_write", input: { file_path: "/repo/a.ts" }, seq: 1, edits: [{ path: "/repo/a.ts", kind: "create", oldText: "", newText: "a\nb" }], result: { text: "ok", isError: false } };
  render(<ToolCallRow call={call} cwd="/repo" />);
  expect(screen.getByTestId("edit-counts").textContent).toBe("+2");
  fireEvent.click(screen.getByRole("button", { name: /^Expand Wrote/ }));
  expect(screen.queryByTestId("diff-block")).toBeNull();
  const toggle = screen.getByTestId("tool-diff-toggle");
  expect(toggle.textContent).toBe("Show diff");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(toggle);
  expect(toggle.textContent).toBe("Hide diff");
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(screen.getByTestId("diff-block").textContent).not.toContain("a.ts");
  expect(screen.queryByText("ok")).toBeNull();
  fireEvent.click(toggle);
  expect(screen.queryByTestId("diff-block")).toBeNull();
});

it("orders a diff's removed lines before the added ones and numbers it where the file says", () => {
  expect(removedFirst([{ kind: "ctx", text: "a" }, { kind: "add", text: "b" }, { kind: "del", text: "c" }]).map((l) => l.kind)).toEqual(["ctx", "del", "add"]);
  expect(snippetStart("Here's the result:\n    41→one\n    42→two", "one\ntwo")).toBe(41);
  expect(snippetStart("    41→one", "missing")).toBeNull();
  expect(unifiedRows("@@ -10,2 +10,2 @@\n ctx\n+new\n-old").map((l) => `${l.kind}${l.oldNo ?? ""}/${l.newNo ?? ""}`)).toEqual(["ctx10/10", "del11/", "add/11"]);
});

it("leaves an edit's diff unnumbered when its result quotes no snippet, rather than guess from the file", () => {
  const call: ToolCall = { callId: "e", name: "Edit", toolType: "file_edit", input: { file_path: "/repo/a.ts" }, seq: 1, edits: [{ path: "/repo/a.ts", kind: "update", oldText: "a", newText: "b" }], result: { text: "The file /repo/a.ts has been updated successfully.", isError: false } };
  render(<ToolCallRow call={call} cwd="/repo" />);
  fireEvent.click(screen.getByRole("button", { name: /^Expand Edited/ }));
  expect(screen.queryByTestId("diff-block")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Show diff" }));
  expect([...screen.getByTestId("diff-block").querySelectorAll("[data-diff-line]")].map((row) => row.textContent)).toEqual(["−a", "+b"]);
});

it("renders 1Password secret_request tool calls with SecretRequestCard and never exposes raw secret values", () => {
  const leaked = "sk_live_NEVER_SHOW_IN_TOOL_ROW_774411";
  const call: ToolCall = {
    callId: "sec-1",
    name: "secret_request",
    toolType: "other",
    seq: 4,
    input: {
      opUri: "op://Engineering/Stripe/api_key",
      envVar: "STRIPE_API_KEY",
      command: "pnpm deploy:staging",
      reason: "Authenticate staging release",
      secret: leaked,
      value: leaked,
    },
    result: { text: `raw output ${leaked}`, isError: false },
  };
  const { container } = render(<ToolCallRow call={call} />);
  expect(screen.getByTestId("secret-request-card")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("Approved — injected directly into child process");
  expect(container.textContent).toContain("op://Engineering/Stripe/api_key");
  expect(container.textContent).toContain("STRIPE_API_KEY");
  expect(container.textContent).not.toContain(leaked);
  expect(container.innerHTML).not.toContain(leaked);
});

it("strips leading cd wrapper prefixes from shell row labels while preserving the raw command in details", () => {
  const fullCmd = "cd /Users/developer/code/my-project-6/.raccoon/worktrees/hi && ls -la && git log --oneline | head";
  expect(cleanShellCommandLabel(fullCmd)).toBe("ls -la && git log --oneline | head");
  expect(cleanShellCommandLabel('cd "/Users/me/my repo" && pnpm test')).toBe("pnpm test");
  expect(cleanShellCommandLabel("cd /only/a/cd")).toBe("cd /only/a/cd");

  const call: ToolCall = {
    callId: "sh-cd",
    name: "Bash",
    toolType: "shell",
    seq: 2,
    input: { command: fullCmd },
    result: { text: "total 8", isError: false },
  };
  const { unmount } = render(<ToolCallRow call={call} />);
  const row = screen.getByTestId("tool-row");
  expect(row.textContent).toContain("ls -la && git log --oneline | head");
  expect(row.textContent).not.toContain("/Users/developer/code/");
  // The folder is not dropped: it stays as a quiet suffix.
  expect(screen.getByTestId("tool-shell-dir").textContent).toBe("in ~/code/my-project-6/.raccoon/worktrees/hi");

  fireEvent.click(screen.getByRole("button", { name: /^Expand Ran/ }));
  expect(screen.getByText(fullCmd)).toBeDefined();
  unmount();

  // In the session's own folder the suffix says nothing new, so it is left out.
  render(<ToolCallRow call={call} cwd="/Users/developer/code/my-project-6/.raccoon/worktrees/hi" />);
  expect(screen.queryByTestId("tool-shell-dir")).toBeNull();
});

it("joins backslash-newline continuations and keeps the cd target", () => {
  expect(shellCommandParts("cd /repo && \\\n  pnpm test --run")).toEqual({ label: "pnpm test --run", dir: "/repo" });
  expect(cleanShellCommandLabel("cd /repo && \\\npnpm test")).toBe("pnpm test");
  expect(shellCommandParts("cd /a; cd 'b c' && make \\\n  all\nnext line")).toEqual({ label: "make all", dir: "b c" });
  expect(shellCommandParts("cd /only/a/cd")).toEqual({ label: "cd /only/a/cd", dir: null });
  expect(shellCommandParts("\n\n  ls")).toEqual({ label: "ls", dir: null });

  render(<ToolCallRow call={{ callId: "sh-cont", name: "Bash", toolType: "shell", seq: 3, input: { command: "cd /repo && \\\n  pnpm test" }, result: { text: "ok", isError: false } }} cwd="/elsewhere" />);
  const row = screen.getByTestId("tool-row");
  expect(row.textContent).toContain("Ran");
  expect(row.textContent).toContain("pnpm test");
  expect(row.textContent).not.toContain("\\");
  expect(screen.getByTestId("tool-shell-dir").textContent).toBe("in /repo");
});

it("humanizes MCP tool verbs and streaming tool previews", () => {
  expect(toolVerb("mcp__terminalx__manage_swarm", false)).toBe("Updating swarm");
  expect(toolVerb("mcp__terminalx__manage_swarm", true)).toBe("Updated swarm");
  expect(toolVerb("mcp__github__list_issues", false)).toBe("GitHub · list issues");
  expect(humanizeStreamingTool("ToolSearch", "select:mcp__terminalx__manage_swarm,mcp__terminalx__post_message")).toEqual({
    verb: "Loading swarm tools",
    preview: "",
  });
  expect(
    humanizeStreamingTool("Bash", "cd /Users/developer/repo && ls -la"),
  ).toEqual({
    verb: "Running",
    preview: "ls -la",
  });
  expect(
    humanizeStreamingTool("mcp__terminalx__manage_swarm", "", '{"action":"add","name":"worker-1"}'),
  ).toEqual({
    verb: "Spawning worker",
    preview: "",
  });
});

it("does not render a disabled Expand button on non-expandable whole-file Read rows", () => {
  const call: ToolCall = {
    callId: "r-whole",
    name: "Read",
    toolType: "file_read",
    input: { file_path: "/repo/src/index.ts" },
    seq: 5,
    result: { text: "1→export const ok = true;\n", isError: false },
  };
  render(<ToolCallRow call={call} cwd="/repo" />);
  expect(screen.queryByRole("button", { name: /Expand/i })).toBeNull();
  expect(screen.getByTestId("tool-row").textContent).toContain("Read");
  expect(screen.getByTestId("tool-row").textContent).toContain("src/index.ts");
});

it("shows +N more and a full-names title on ToolGroupRow when more than 4 files are grouped", () => {
  const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"];
  const calls: ToolCall[] = files.map((file, i) => ({
    callId: `read-${i}`,
    name: "Read",
    toolType: "file_read",
    input: { file_path: `/repo/${file}` },
    seq: i + 1,
    result: { text: "ok", isError: false },
  }));
  render(<ToolGroupRow name="Read" calls={calls} cwd="/repo" />);
  const group = screen.getByTestId("tool-group-row");
  expect(group.textContent).toContain("a.ts, b.ts, c.ts, d.ts +2 more");
  const targetSpan = group.querySelector("[title='a.ts, b.ts, c.ts, d.ts, e.ts, f.ts']");
  expect(targetSpan).toBeTruthy();
});

it("toggles long inline diffs between folded and all lines in DiffBlock and UnifiedBlock", () => {
  const oldLines = Array.from({ length: 50 }, (_, i) => `old ${i}`).join("\n");
  const newLines = Array.from({ length: 50 }, (_, i) => `new ${i}`).join("\n");
  const { unmount } = render(<DiffBlock path="a.ts" oldText={oldLines} newText={newLines} maxLines={10} />);
  expect(screen.getByTestId("diff-block").querySelectorAll("[data-diff-line]")).toHaveLength(10);
  const toggle = screen.getByTestId("diff-toggle-lines");
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.textContent).toBe("Show all 100 lines");
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(toggle.textContent).toBe("Show fewer lines");
  expect(screen.getByTestId("diff-block").querySelectorAll("[data-diff-line]")).toHaveLength(100);
  fireEvent.click(toggle);
  expect(screen.getByTestId("diff-block").querySelectorAll("[data-diff-line]")).toHaveLength(10);
  unmount();

  const unified = "@@ -1,1 +1,20 @@\n" + Array.from({ length: 20 }, (_, i) => `+added ${i}`).join("\n");
  render(<UnifiedBlock path="b.ts" unified={unified} maxLines={5} />);
  expect(screen.getByTestId("diff-block").querySelectorAll("[data-diff-line]")).toHaveLength(5);
  const unifiedToggle = screen.getByTestId("diff-toggle-lines");
  expect(unifiedToggle.textContent).toBe("Show all 20 lines");
  fireEvent.click(unifiedToggle);
  expect(screen.getByTestId("diff-block").querySelectorAll("[data-diff-line]")).toHaveLength(20);
  expect(unifiedToggle.textContent).toBe("Show fewer lines");
});

it("keeps grouped shell command rows clean without passing commands through fileName()", () => {
  const calls: ToolCall[] = [
    { callId: "sh-1", name: "Bash", toolType: "shell", input: { command: "find src -name '*.test.*' 2>/dev/null | wc -l" }, seq: 1, result: { text: "42", isError: false } },
    { callId: "sh-2", name: "Bash", toolType: "shell", input: { command: 'grep -rn "foo/bar|PATHS|externalUrls|EXTERNAL" src | head -60' }, seq: 2, result: { text: "hit", isError: false } },
    { callId: "sh-3", name: "Bash", toolType: "shell", input: { command: "git status --short" }, seq: 3, result: { text: "", isError: false } },
    { callId: "sh-4", name: "Bash", toolType: "shell", input: { command: "pnpm lint:type-scale" }, seq: 4, result: { text: "ok", isError: false } },
  ];
  render(<ToolGroupRow name="Bash" calls={calls} cwd="/repo" />);
  const group = screen.getByTestId("tool-group-row");
  expect(group.textContent).toBe("Ran 4 commands");
  expect(group.textContent).not.toContain("null");
  expect(group.textContent).not.toContain("PATHS");
});

it("humanizes Codex and ACP tool verbs and swarm kill/read_board/post_message rows cleanly", () => {
  expect(toolVerb("commandExecution", false)).toBe("Running");
  expect(toolVerb("commandExecution", true)).toBe("Ran");
  expect(toolVerb("exec_command", true)).toBe("Ran");
  expect(toolVerb("fileChange", true)).toBe("Edited");
  expect(toolVerb("execute", true)).toBe("Ran");
  expect(toolVerb("read", true)).toBe("Read");
  expect(toolVerb("edit", true)).toBe("Edited");

  render(
    <>
      <ToolCallRow
        call={{
          callId: "k1",
          name: "mcp__terminalx__manage_swarm",
          toolType: "other",
          seq: 1,
          input: { action: "kill", name: "hip4-markets" },
          result: { text: JSON.stringify({ ok: true }), isError: false },
        }}
      />
      <ToolCallRow
        call={{
          callId: "r1",
          name: "read_board",
          toolType: "other",
          seq: 2,
          input: { since: 191 },
          result: {
            text: JSON.stringify({
              messages: [
                { seq: 192, agent: "a", text: "hi" },
                { seq: 197, agent: "b", text: "done" },
              ],
            }),
            isError: false,
          },
        }}
      />
      <ToolCallRow
        call={{
          callId: "p1",
          name: "post_message",
          toolType: "other",
          seq: 3,
          input: { text: "@verifier Ready" },
          result: { text: JSON.stringify({ seq: 198 }), isError: false },
        }}
      />
    </>,
  );

  expect(screen.getByTestId("swarm-manage-tool-card").textContent).toContain("Killed worker");
  expect(screen.getByTestId("swarm-manage-tool-card").textContent).toContain("@hip4-markets");
  expect(screen.getByTestId("swarm-read-tool-card").textContent).toContain("2 messages (#192–#197)");
  expect(screen.getByTestId("swarm-post-tool-card").textContent).toContain("#198");
});
