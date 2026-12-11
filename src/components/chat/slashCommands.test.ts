import { describe, expect, it } from "vitest";
import { APP_SLASH_COMMANDS, buildSlashPickerItems } from "./slashCommands";
import { getActivePluginSlashCommands } from "@/lib/marketplacePlugins";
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

  it("includes slash commands for added enabled Marketplace plugins (/gdocs, /gsheets, /gmail, etc.) and hides disabled ones", () => {
    const active = getActivePluginSlashCommands({
      added: ["google-docs", "google-sheets", "google-slides", "google-drive", "google-calendar", "gmail"],
      disabled: ["google-slides"],
    });
    expect(active.map((cmd) => cmd.name)).toEqual(["gdocs", "gsheets", "gdrive", "gcalendar", "gmail"]);

    const allItems = buildSlashPickerItems({
      harness: "claude",
      query: "",
      commands: remoteCommands,
      snippets,
      pluginCommands: active,
    });
    const pluginItems = allItems.filter((item) => item.group === "Plugins");
    expect(pluginItems.map((item) => item.label)).toEqual([
      "/gdocs",
      "/gsheets",
      "/gdrive",
      "/gcalendar",
      "/gmail",
    ]);

    const filtered = buildSlashPickerItems({
      harness: "claude",
      query: "gdocs",
      commands: remoteCommands,
      snippets,
      pluginCommands: active,
    });
    expect(filtered.map((item) => item.label)).toEqual(["/gdocs"]);
    expect(filtered[0].hint).toBe("Google Docs");
  });
});

describe("slash command icons", () => {
  it("gives app commands, swarm and common agent built-ins their own icon, not the generic one", async () => {
    const { SlashSquare } = await import("@/icons");
    const { slashCommandIcon } = await import("./slashCommands");
    const names = ["clear", "restart", "plan", "compact", "fast", "add-dir", "swarm", "mcp", "agents", "hooks", "memory", "permissions", "plugins", "model", "review", "init", "cost", "status", "config", "help"];
    for (const name of names) expect(slashCommandIcon(name, "builtin"), name).not.toBe(SlashSquare);
    // clear and compact read differently.
    expect(slashCommandIcon("clear", "builtin")).not.toBe(slashCommandIcon("compact", "builtin"));
  });

  it("falls back to a type icon for skills, plugins and unknown commands", async () => {
    const { Puzzle, SlashSquare, Sparkles, UserRound } = await import("@/icons");
    const { slashCommandIcon } = await import("./slashCommands");
    expect(slashCommandIcon("deploy", "skill")).toBe(Sparkles);
    // A skill keeps the skill icon even when its name matches a built-in.
    expect(slashCommandIcon("review", "skill")).toBe(Sparkles);
    expect(slashCommandIcon("ship-it", "plugin")).toBe(Puzzle);
    expect(slashCommandIcon("my-own", "user")).toBe(UserRound);
    expect(slashCommandIcon("unheard-of", "builtin")).toBe(SlashSquare);
  });

  it("uses the same icons in the picker rows", async () => {
    const { slashCommandIcon } = await import("./slashCommands");
    const items = buildSlashPickerItems({
      harness: "claude",
      query: "",
      commands: [
        { name: "model", description: "Pick a model", source: "builtin" },
        { name: "deploy", description: "Deploy service", source: "skill" },
      ],
      snippets: [],
      includeSwarmCommand: true,
    });
    const iconOf = (id: string) => (items.find((item) => item.id === id)?.icon as { type?: unknown } | undefined)?.type;
    expect(iconOf("model")).toBe(slashCommandIcon("model", "builtin"));
    expect(iconOf("deploy")).toBe(slashCommandIcon("deploy", "skill"));
    expect(iconOf("swarm")).toBe(slashCommandIcon("swarm", "app"));
    expect(iconOf("clear")).toBe(slashCommandIcon("clear", "app"));
  });
});

describe("leadingCommandChip", () => {
  it("finds a known command followed by a space at the very start", async () => {
    const { leadingCommandChip } = await import("./slashCommands");
    const known = new Set(["review", "add-dir"]);
    expect(leadingCommandChip("/review fix the bug", known)).toEqual({ name: "review", length: 8 });
    expect(leadingCommandChip("/review ", known)).toEqual({ name: "review", length: 8 });
    expect(leadingCommandChip("/Review x", known)).toEqual({ name: "Review", length: 8 });
    expect(leadingCommandChip("/add-dir ~/code", known)).toEqual({ name: "add-dir", length: 9 });
  });

  it("is null while the name is still being typed, unknown, or not at the start", async () => {
    const { leadingCommandChip } = await import("./slashCommands");
    const known = new Set(["review"]);
    expect(leadingCommandChip("/review", known)).toBeNull();
    expect(leadingCommandChip("/revie w", known)).toBeNull();
    expect(leadingCommandChip(" /review x", known)).toBeNull();
    expect(leadingCommandChip("please /review x", known)).toBeNull();
    expect(leadingCommandChip("/review\nnext", known)).toBeNull();
    expect(leadingCommandChip("", known)).toBeNull();
  });
});
