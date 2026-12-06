import { describe, expect, it } from "vitest";
import { APP_SLASH_COMMANDS, buildSlashPickerItems } from "./slashCommands";
import type { SlashCommand } from "@/lib/api";
import type { PromptSnippet } from "@/lib/prefs";

const remoteCommands: SlashCommand[] = [
  { name: "compact", description: "CLI compact", source: "builtin" },
  { name: "review", description: "Review pending diff", argumentHint: "[pr]", source: "user" },
  { name: "deploy", description: "Deploy service", source: "skill" },
];

const snippets: PromptSnippet[] = [
  { id: "s1", name: "pr-check", keyword: "pr-check", text: "Check the PR for regressions" },
];

describe("buildSlashPickerItems", () => {
  it("groups TerminalX app commands, Snippets, agent commands, and Skills in order", () => {
    const items = buildSlashPickerItems({
      harness: "claude",
      query: "",
      commands: remoteCommands,
      snippets,
    });

    expect(items.filter((item) => item.group === "TerminalX").map((item) => item.id)).toEqual(
      APP_SLASH_COMMANDS.map((cmd) => cmd.name),
    );
    expect(items.filter((item) => item.group === "Snippets").map((item) => item.label)).toEqual(["/pr-check"]);
    expect(items.filter((item) => item.group === "Claude Code").map((item) => item.id)).toEqual(["review"]);
    expect(items.filter((item) => item.group === "Skills").map((item) => item.id)).toEqual(["deploy"]);
  });

  it("filters app commands via availableAppCommands without duplicating APP_SLASH_COMMANDS", () => {
    const items = buildSlashPickerItems({
      harness: "claude",
      query: "",
      commands: [...remoteCommands, { name: "fast", description: "CLI fast mode", source: "builtin" }],
      snippets,
      availableAppCommands: ["clear", "restart", "plan", "compact"],
    });

    const appIds = items.filter((item) => item.group === "TerminalX").map((item) => item.id);
    expect(appIds).toEqual(["clear", "restart", "plan", "compact"]);
    expect(appIds).not.toContain("add-dir");
    expect(appIds).not.toContain("fast");

    // Compact is already shown in TerminalX so it is deduplicated from Claude Code,
    // while commands omitted from availableAppCommands are not hidden if the CLI provides them.
    const agentIds = items.filter((item) => item.group === "Claude Code").map((item) => item.id);
    expect(agentIds).toEqual(["review", "fast"]);
  });

  it("still respects harness restrictions when availableAppCommands includes fast", () => {
    const items = buildSlashPickerItems({
      harness: "codex",
      query: "",
      commands: [],
      snippets: [],
      availableAppCommands: ["clear", "restart", "plan", "compact", "fast"],
    });

    expect(items.map((item) => item.id)).toEqual(["clear", "restart", "plan", "compact"]);
  });
});
