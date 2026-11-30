import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LinkedDirsBar, shortFolderPath } from "./LinkedDirsBar";
import {
  buildMentionPickerItems,
  formatPathMention,
  formatSubagentMention,
  MENTION_ADD_DIR,
  MENTION_TERMINAL_GROUP,
  parseMentionItem,
} from "./mentionSources";

afterEach(cleanup);

describe("mentionSources and LinkedDirsBar (PRO-213)", () => {
  const shells = [
    { id: "s1:1", sessionId: "s1", title: "zsh · tests", created: "now", exited: false, exitCode: null },
    { id: "s1:2", sessionId: "s1", title: "dev server", created: "now", exited: false, exitCode: null },
  ];
  const subagents = [
    { name: "code-reviewer", description: "Reviews diffs", source: "project" as const, path: "/repo/.claude/agents/code-reviewer.md" },
    { name: "docs", description: "Writes documentation", source: "user" as const, path: "/home/.claude/agents/docs.md" },
  ];
  const fileHits = [
    { path: "src/app.ts", name: "app.ts", score: 10 },
  ];

  it("includes Terminal output, Add directory, Sub-agents, and Files for Claude tabs", () => {
    const items = buildMentionPickerItems({
      harness: "claude",
      query: "",
      shells,
      subagents,
      fileHits,
    });

    expect(items.find((i) => i.id === MENTION_TERMINAL_GROUP)?.label).toBe("Terminal output · 2 shells");
    expect(items.find((i) => i.id === MENTION_ADD_DIR)?.label).toBe("Add directory…");
    expect(items.filter((i) => i.group === "Sub-agents").map((i) => i.label)).toEqual(["code-reviewer", "docs"]);
    expect(items.filter((i) => i.group === "Files and folders").map((i) => i.label)).toEqual(["app.ts"]);
  });

  it("omits Sub-agents for Codex tabs", () => {
    const items = buildMentionPickerItems({
      harness: "codex",
      query: "",
      shells,
      subagents,
      fileHits,
    });

    expect(items.some((i) => i.group === "Sub-agents")).toBe(false);
    expect(items.find((i) => i.id === MENTION_TERMINAL_GROUP)).toBeTruthy();
    expect(items.find((i) => i.id === MENTION_ADD_DIR)).toBeTruthy();
    expect(items.find((i) => i.id === "src/app.ts")).toBeTruthy();
  });

  it("expands Terminal output into the session's shells with live 400-line detail", () => {
    const items = buildMentionPickerItems({
      harness: "claude",
      query: "",
      shells,
      subagents,
      fileHits,
      terminalExpanded: true,
    });

    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      group: "Attach what a shell printed",
      label: "zsh · tests",
      detail: "live · last 400 lines",
    });
    expect(parseMentionItem(items[0].id)).toEqual({ kind: "terminal", paneId: "s1:1" });
  });

  it("formats sub-agent mentions and paths cleanly", () => {
    expect(formatSubagentMention("code-reviewer")).toBe("@agent-code-reviewer ");
    expect(formatPathMention("/tmp/terminal-output.txt")).toBe("@/tmp/terminal-output.txt ");
    expect(formatPathMention("/tmp/my output.txt")).toBe('@"/tmp/my output.txt" ');
  });

  it("renders removable linked directory chips and shortens home paths", () => {
    expect(shortFolderPath("/Users/alice/code/terminalx-server")).toBe("~/code/terminalx-server");
    const onRemove = vi.fn();
    render(
      <LinkedDirsBar
        dirs={["/Users/alice/code/terminalx-server", "/Users/alice/code/shared"]}
        onRemove={onRemove}
      />,
    );

    expect(screen.getByText("Linked ~/code/terminalx-server")).toBeTruthy();
    expect(screen.getByText("Linked ~/code/shared")).toBeTruthy();
    expect(screen.getByText("2 linked to this tab")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Remove linked directory ~/code/shared" }));
    expect(onRemove).toHaveBeenCalledWith("/Users/alice/code/shared");
  });
});
