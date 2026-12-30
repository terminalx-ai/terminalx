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
  expect(screen.getByTestId("turn-changes-toggle").textContent).toContain("1 file changed+24−1");
  fireEvent.click(screen.getByTestId("turn-changes-toggle"));
  expect(screen.getByTestId("turn-changes-list").textContent).toContain("app.ts+24 −1");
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
  expect(screen.getByTestId("turn-changes-toggle").textContent).toContain("1 file changed+1−2");
  fireEvent.click(screen.getByTestId("turn-changes-toggle"));
  expect(screen.getByTestId("turn-changes-list").textContent).toContain("app.ts+1 −2");
});

// PRO-378: what each kind of row says after its target.
import { cleanShellCommandLabel, commitLine, exitCodeOf, formatPromptPath, gitStep, humanizeShellCommand, humanizeStreamingTool, readLineCount, readLineRange, searchCounts, shellCommandParts, shellSummaryOf, stepDuration, toolVerb } from "./ToolCallRow";
import { DiffBlock, UnifiedBlock, removedFirst, snippetStart, unifiedRows } from "./DiffBlock";
import { fireEvent } from "@testing-library/react";

/** A running mark: the working pinwheel, or a spinner left anywhere. */
const RUNNING_MARK = 'svg.animate-spin, [data-status-pinwheel="working"]';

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
  expect(screen.getByRole("status").textContent).toBe("Approved — bound for isolated child env injection");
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
  expect(row.textContent).toContain("list directory and view git log");
  expect(row.textContent).not.toContain("/Users/developer/code/");
  expect(row.textContent).not.toContain("ls -la");
  // The folder is not dropped: it stays as a quiet suffix.
  expect(screen.getByTestId("tool-shell-dir").textContent).toBe("in ~/code/my-project-6/.raccoon/worktrees/hi");

  fireEvent.click(screen.getByRole("button", { name: /^Expand Ran/ }));
  expect(screen.getByTestId("shell-leaf-command").textContent).toContain("~/.../hi $");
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
  expect(screen.getByRole("button", { name: "Expand Ran tests" })).toBeDefined();
  expect(row.textContent).not.toContain("\\");
  expect(screen.getByTestId("tool-shell-dir").textContent).toBe("in /repo");
});

it("humanizes MCP tool verbs and streaming tool previews", () => {
  expect(toolVerb("mcp__terminalx__manage_swarm", false)).toBe("Updating the team");
  expect(toolVerb("mcp__terminalx__manage_swarm", true)).toBe("Updated the team");
  expect(toolVerb("mcp__github__list_issues", false)).toBe("GitHub · list issues");
  expect(humanizeStreamingTool("ToolSearch", "select:mcp__terminalx__manage_swarm,mcp__terminalx__post_message")).toEqual({
    verb: "Loading team tools",
    preview: "",
  });
  expect(
    humanizeStreamingTool("Bash", "cd /Users/developer/repo && ls -la"),
  ).toEqual({
    verb: "Running",
    preview: "list directory",
  });
  expect(
    humanizeStreamingTool("Bash", "git status", '{"command":"git status","description":"Check git status"}'),
  ).toEqual({
    verb: "Running",
    preview: "check git status",
  });
  expect(
    humanizeStreamingTool("mcp__terminalx__manage_swarm", "", '{"action":"add","name":"worker-1"}'),
  ).toEqual({
    verb: "Starting an agent",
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

  expect(screen.getByTestId("swarm-manage-tool-card").textContent).toContain("Ended an agent");
  expect(screen.getByTestId("swarm-manage-tool-card").textContent).toContain("@hip4-markets");
  expect(screen.getByTestId("swarm-read-tool-card").textContent).toContain("2 messages (#192–#197)");
  expect(screen.getByTestId("swarm-post-tool-card").textContent).toContain("#198");
});

it("prefers structured description / toolSummary / summary / title on Claude, Codex, and ACP shell calls", () => {
  const claudeDesc: ToolCall = {
    callId: "c-desc",
    name: "Bash",
    toolType: "shell",
    seq: 1,
    title: "Bash git status --short",
    input: { command: "git status --short", description: "Check git status" },
    result: { text: "M a.ts", isError: false },
  };
  const codexSummary: ToolCall = {
    callId: "x-sum",
    name: "exec_command",
    toolType: "shell",
    seq: 2,
    input: { cmd: "ls -la audit/", toolSummary: "List audit directory" },
    result: { text: "REPORT.md", isError: false },
  };
  const acpTitle: ToolCall = {
    callId: "a-title",
    name: "execute",
    toolType: "shell",
    seq: 3,
    title: "View PR #215 metadata and comments",
    input: { command: "gh pr view 215 --json title,comments" },
    result: { text: "{}", isError: false },
  };
  const syntheticRawTitle: ToolCall = {
    callId: "c-raw-title",
    name: "Bash",
    toolType: "shell",
    seq: 4,
    title: "Bash ls -la audit/; awk '/^## Automated/{p=1} /^## Findings/{p=0} p' audit/REPORT.md",
    input: { command: "ls -la audit/; awk '/^## Automated/{p=1} /^## Findings/{p=0} p' audit/REPORT.md" },
    result: { text: "total 16", isError: false },
  };

  expect(shellSummaryOf(claudeDesc)).toBe("check git status");
  expect(shellSummaryOf(codexSummary)).toBe("list audit directory");
  expect(shellSummaryOf(acpTitle)).toBe("view PR #215 metadata and comments");
  expect(shellSummaryOf(syntheticRawTitle)).toBe("list directory audit/ and inspect REPORT.md");

  render(
    <>
      <ToolCallRow call={claudeDesc} />
      <ToolCallRow call={codexSummary} />
      <ToolCallRow call={acpTitle} />
      <ToolCallRow call={syntheticRawTitle} />
    </>,
  );
  const rows = screen.getAllByTestId("tool-row");
  expect(rows[0].textContent).toContain("Rancheck git status");
  expect(rows[1].textContent).toContain("Ranlist audit directory");
  expect(rows[2].textContent).toContain("Ranview PR #215 metadata and comments");
  expect(rows[3].textContent).toContain("Ranlist directory audit/ and inspect REPORT.md");
  expect(rows[3].textContent).not.toContain("awk");
  expect(rows[3].textContent).not.toContain("Automated");
});

it("humanizes raw shell commands across ls, awk, pipes, git, gh, cargo, vitest, tsc, curl, and ssh", () => {
  expect(humanizeShellCommand("ls -la audit/")).toBe("list directory audit/");
  expect(humanizeShellCommand("ls -la audit/; awk '/^## Automated/{p=1} /^## Findings/{p=0} p' audit/REPORT.md")).toBe("list directory audit/ and inspect REPORT.md");
  expect(humanizeShellCommand("find src -name '*.test.*' 2>/dev/null | wc -l")).toBe("count files in src");
  expect(humanizeShellCommand("tree src/components")).toBe("list files in src/components");
  expect(humanizeShellCommand("git status --short")).toBe("check git status");
  expect(humanizeShellCommand("git diff origin/main")).toBe("inspect git diff");
  expect(humanizeShellCommand("git log --oneline -5")).toBe("view git log");
  expect(humanizeShellCommand("git fetch origin")).toBe("fetch repository updates");
  expect(humanizeShellCommand("git pull --rebase")).toBe("fetch repository updates");
  expect(humanizeShellCommand("git checkout -b feat/ui")).toBe("switch git branch");
  expect(humanizeShellCommand("git switch main")).toBe("switch git branch");
  expect(humanizeShellCommand("git commit -m 'Polish leaves'")).toBe("create git commit");
  expect(humanizeShellCommand("git push -u origin main")).toBe("push branch");
  expect(humanizeShellCommand("gh pr view 215 --json title")).toBe("check pull request #215");
  expect(humanizeShellCommand("gh pr view https://github.com/terminalx-ai/terminalx/pull/1908 --json number,title")).toBe("check pull request #1908");
  expect(humanizeShellCommand("git remote -v")).toBe("inspect git remotes");
  expect(humanizeShellCommand("gh pr list --state open")).toBe("list pull requests");
  expect(humanizeShellCommand("gh run view 47544176706 --log-failed")).toBe("inspect CI run");
  expect(humanizeShellCommand('rg "tool_use_id" src/ | head -40')).toBe("search codebase");
  expect(humanizeShellCommand('grep -rn "foo|bar" src/')).toBe("search codebase");
  expect(humanizeShellCommand("git grep useDisclosure")).toBe("search codebase");
  expect(humanizeShellCommand("sed -n '1,40p' package.json")).toBe("inspect package.json");
  expect(humanizeShellCommand("cat /etc/hosts | head -5")).toBe("inspect hosts");
  expect(humanizeShellCommand("head -n 20")).toBe("inspect file");
  expect(humanizeShellCommand("cargo test --workspace")).toBe("run Rust tests");
  expect(humanizeShellCommand("cargo clippy --all-targets")).toBe("run Rust clippy");
  expect(humanizeShellCommand("cargo check")).toBe("check Rust build");
  expect(humanizeShellCommand("cargo build --release")).toBe("check Rust build");
  expect(humanizeShellCommand("pnpm exec vitest run src/components/chat/")).toBe("run tests");
  expect(humanizeShellCommand("pytest -q tests/")).toBe("run tests");
  expect(humanizeShellCommand("pnpm exec tsc --noEmit && pnpm build")).toBe("run typecheck and build");
  expect(humanizeShellCommand("vite build")).toBe("run typecheck and build");
  expect(humanizeShellCommand("curl -sS https://api.github.com/repos/a/b | jq .name")).toBe("fetch URL");
  expect(humanizeShellCommand("ssh ubuntu@10.0.0.1 'systemctl status app'")).toBe("run remote SSH command");
  expect(humanizeShellCommand("scp build.tar.gz ubuntu@10.0.0.1:/tmp/")).toBe("run remote SSH command");
  expect(humanizeShellCommand("/bin/bash -lc 'git fetch origin && git log --oneline -5'")).toBe("fetch repository updates and view git log");
  expect(formatPromptPath("/Users/developer/code/org/terminalx_architecture_workspace")).toBe("~/.../terminalx_architecture_workspace");
  expect(formatPromptPath("/repo")).toBe("/repo");
});

it("renders an expanded shell leaf card with prompt header, full command, and scrollable output container, while keeping non-zero exits visible when collapsed", () => {
  const longJson = Array.from({ length: 60 }, (_, i) => `  "line_${i}": "value_${i}"`).join(",\n");
  const fullCmd = "git fetch origin && gh pr list --json number,title";
  const okCall: ToolCall = {
    callId: "leaf-ok",
    name: "Bash",
    toolType: "shell",
    seq: 1,
    startedTs: "2026-12-05T10:00:00.000Z",
    endedTs: "2026-12-05T10:00:01.200Z",
    input: { command: fullCmd, description: "Fetch origin and list PRs" },
    result: { text: `{\n${longJson}\n}`, isError: false, exitCode: 0 },
  };
  const failCall: ToolCall = {
    callId: "leaf-fail",
    name: "commandExecution",
    toolType: "shell",
    seq: 2,
    input: { command: "cargo test --workspace" },
    result: { text: "Exit code 101\ntest failed", isError: true, exitCode: 101 },
  };

  render(
    <>
      <ToolCallRow call={okCall} cwd="/Users/developer/code/org/terminalx" />
      <ToolCallRow call={failCall} cwd="/Users/developer/code/org/terminalx" />
    </>,
  );

  // Collapsed success row keeps exit 0 hidden at rest (opacity-0) so collapsed rows stay calm.
  const exits = screen.getAllByTestId("tool-exit");
  expect(exits[0].className).toContain("opacity-0");
  expect(exits[0].textContent).toBe("exit 0 · 1.2s");
  // Collapsed failure row visibly surfaces non-zero exit calmly.
  expect(exits[1].className).toContain("text-destructive");
  expect(exits[1].className).not.toContain("opacity-0");
  expect(exits[1].textContent).toBe("· Exited with code 101");

  // Expanding the success row renders the quiet leaf card with prompt header + scrollable output.
  expect(screen.queryByTestId("shell-leaf-card")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^Expand Ran fetch origin and list PRs/ }));
  const card = screen.getByTestId("shell-leaf-card");
  expect(card.className).toContain("rounded-xl");
  expect(card.className).toContain("tx-quiet");
  expect(card.className).not.toMatch(/border|hairline/);
  expect(screen.getByTestId("shell-leaf-command").textContent).toContain("~/.../terminalx $");
  expect(screen.getByTestId("shell-leaf-command").textContent).toContain(fullCmd);
  expect(screen.getByTestId("shell-leaf-exit").textContent).toBe("exit 0 · 1.2s");
  const output = screen.getByTestId("shell-leaf-output");
  expect(output.className).toContain("max-h-[280px]");
  expect(output.className).toContain("overflow-y-auto");
  expect(output.className).toContain("scrollbar-thin");
  expect(output.textContent).toContain('"line_59": "value_59"');
});

it("expands grouped shell command rows into individual human-readable command leaves and shows line ranges on partial Read calls", () => {
  const calls: ToolCall[] = [
    { callId: "g-1", name: "Bash", toolType: "shell", seq: 1, input: { command: "git status --short" }, result: { text: "", isError: false } },
    { callId: "g-2", name: "Bash", toolType: "shell", seq: 2, input: { command: "pnpm exec tsc --noEmit" }, result: { text: "", isError: false } },
  ];
  const partialRead: ToolCall = {
    callId: "r-slice",
    name: "Read",
    toolType: "file_read",
    seq: 3,
    input: { file_path: "/repo/CLAUDE.md", offset: 1, limit: 103 },
    result: { text: Array.from({ length: 103 }, (_, i) => `${i + 1}→line`).join("\n"), isError: false },
  };
  expect(readLineRange(partialRead, 103)).toBe("#L1-103");

  render(
    <>
      <ToolGroupRow name="Bash" calls={calls} cwd="/repo" />
      <ToolCallRow call={partialRead} cwd="/repo" />
    </>,
  );

  expect(screen.getByTestId("tool-read-range").textContent).toBe("#L1-103");
  const group = screen.getByTestId("tool-group-row");
  expect(group.textContent).toBe("Ran 2 commands");
  fireEvent.click(group);
  const childRows = screen.getAllByTestId("tool-row");
  expect(childRows.some((r) => r.textContent?.includes("check git status"))).toBe(true);
  expect(childRows.some((r) => r.textContent?.includes("typecheck and build"))).toBe(true);
});

it("keeps active tool groups spinner-free when collapsed and expanded", () => {
  const calls: ToolCall[] = [
    { callId: "g-done", name: "Bash", toolType: "shell", seq: 1, input: { command: "git status --short" }, result: { text: "", isError: false } },
    { callId: "g-live", name: "Bash", toolType: "shell", seq: 2, input: { command: "git pull", description: "Pull latest changes" } },
  ];
  const { container } = render(<ToolGroupRow name="Bash" calls={calls} cwd="/repo" />);
  expect(container.querySelectorAll("svg.animate-spin")).toHaveLength(0);
  expect(container.querySelectorAll(RUNNING_MARK)).toHaveLength(1);
  fireEvent.click(screen.getByTestId("tool-group-row"));
  expect(screen.getByTestId("tool-running")).toBeDefined();
  expect(container.querySelector('[data-testid="tool-row"][aria-busy="true"]')).not.toBeNull();
  expect(container.querySelectorAll("svg.animate-spin")).toHaveLength(0);
  expect(container.querySelectorAll(RUNNING_MARK)).toHaveLength(1);
});

it("keeps a running shell row label stable across hover, expand, and collapse alongside other shell rows", () => {
  const gitCall: ToolCall = {
    callId: "",
    name: "execute",
    toolType: "shell",
    seq: 2,
    input: { command: "git checkout main && git log -n 5", description: "Check out main and git log" },
    result: { text: "Switched to branch 'main'", isError: false, exitCode: 0 },
  };
  const prChecksCall: ToolCall = {
    callId: "",
    name: "execute",
    toolType: "shell",
    seq: 8,
    input: { command: "cd /Users/dev/worktrees/review-latest-pr-dev && gh pr checks 276 --watch --interval 15" },
  };

  render(
    <>
      <ToolCallRow call={gitCall} cwd="/Users/dev/worktrees/review-latest-pr-dev" />
      <ToolCallRow call={prChecksCall} cwd="/Users/dev/worktrees/review-latest-pr-dev" />
    </>,
  );

  const rows = screen.getAllByTestId("tool-row");
  expect(rows).toHaveLength(2);
  expect(rows[0].textContent).toContain("Ran");
  expect(rows[0].textContent).toContain("check out main and git log");
  expect(rows[1].textContent).toContain("Running");
  expect(rows[1].textContent).toContain("check pull request #276");

  // Hovering the running PR checks row must never mutate its label to another command.
  fireEvent.pointerEnter(rows[1]);
  fireEvent.mouseEnter(rows[1]);
  expect(rows[1].textContent).toContain("Running");
  expect(rows[1].textContent).toContain("check pull request #276");
  expect(rows[1].textContent).not.toContain("check out main and git log");

  // Clicking expands only the PR checks row and keeps its label intact.
  fireEvent.click(rows[1]);
  expect(rows[1].textContent).toContain("check pull request #276");
  expect(screen.getAllByTestId("shell-leaf-card")).toHaveLength(1);
  expect(screen.getByTestId("shell-leaf-command").textContent).toContain("gh pr checks 276 --watch --interval 15");

  // Collapsing keeps the exact same label.
  fireEvent.click(rows[1]);
  expect(screen.queryByTestId("shell-leaf-card")).toBeNull();
  expect(rows[1].textContent).toContain("check pull request #276");
});

it("stops spinning unresolved rows when paused and orders completed calls ahead of running calls in ToolGroupRow", () => {
  const calls: ToolCall[] = [
    { callId: "g-live", name: "Bash", toolType: "shell", seq: 1, input: { command: "gh pr checks 276 --watch" } },
    { callId: "g-done-1", name: "Bash", toolType: "shell", seq: 2, input: { command: "dotnet build" }, result: { text: "ok", isError: false, exitCode: 0 } },
    { callId: "g-done-2", name: "Bash", toolType: "shell", seq: 3, input: { command: "dotnet test" }, result: { text: "ok", isError: false, exitCode: 0 } },
  ];
  const { container, rerender } = render(<ToolGroupRow name="Bash" calls={calls} cwd="/repo" />);
  fireEvent.click(screen.getByTestId("tool-group-row"));
  const rows = screen.getAllByTestId("tool-row");
  expect(rows.map((r) => r.textContent)).toEqual([
    expect.stringContaining("dotnet"),
    expect.stringContaining("dotnet"),
    expect.stringContaining("check pull request #276"),
  ]);
  expect(container.querySelectorAll("svg.animate-spin")).toHaveLength(0);
  expect(container.querySelectorAll(RUNNING_MARK)).toHaveLength(1);

  // Paused tools still show the clock.
  rerender(<ToolGroupRow name="Bash" calls={calls} cwd="/repo" paused />);
  expect(container.querySelectorAll(RUNNING_MARK)).toHaveLength(0);
  expect(screen.getByTestId("tool-paused")).toBeDefined();
});

it("shows a browser step result as a step row, not raw JSON", () => {
  const call: ToolCall = {
    callId: "step-1",
    name: "browser_subagent",
    toolType: "other",
    seq: 9,
    input: {},
    result: {
      text: "```json\n" + JSON.stringify({ ok: false, action: "script", intent: "Retry loading the PR page", saved_to: "/home/someone/.gemini/brain/outputs/step_4.json",
        error: { code: "ACTION_FAILED", message: "page.goto(\"https://github.com/acme/app/pull/7\"): Navigation timeout of 10000ms exceeded" }, has_screenshot: false }) + "\n```",
      isError: false,
    },
  };
  const { container } = render(<ToolCallRow call={call} defaultOpen />);
  const step = screen.getByTestId("step-result");
  expect(step.getAttribute("data-ok")).toBe("false");
  expect(step.textContent).toContain("github.com › acme/app/pull/7");
  expect(screen.getByTestId("step-result-summary").textContent).toBe("Timed out after 10 s");
  expect(container.querySelector("pre")).toBeNull();
  expect(container.textContent).not.toContain("someone");
});

it("prettifies and folds long JSON output it has no card for", () => {
  const output = JSON.stringify(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`key${i}`, i])));
  const call: ToolCall = { callId: "json-1", name: "list_things", toolType: "other", seq: 10, input: {}, result: { text: output, isError: false } };
  render(<ToolCallRow call={call} defaultOpen />);
  const folded = screen.getByTestId("folded-json");
  expect(folded.textContent!.split("\n")).toHaveLength(12);
  expect(folded.textContent).toContain('  "key0": 0,');
  expect(screen.getByRole("button", { name: "Show all 22 lines" })).toBeTruthy();
});

it.each([
  [{ command: ["/bin/zsh", "-lc", "git status --short"] }, "check git status"],
  [{ CommandLine: "gh pr edit 1908 --title 'New title'" }, "update pull request #1908 title"],
  [{ description: "Verify the release" }, "verify the release"],
  [null, "shell command"],
] as const)("gives the command row a target for %j", (input, label) => {
  const call: ToolCall = { callId: "cmd", name: "commandExecution", toolType: "other", seq: 1, input, result: { text: "ok", isError: false } };
  render(<ToolCallRow call={call} />);
  expect(screen.getByRole("button", { name: `Expand Ran ${label}` })).toBeTruthy();
});
