import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PickerMenu } from "./PickerMenu";
import {
  APP_SLASH_COMMANDS,
  buildSlashPickerItems,
  parseAppSlashCommand,
  terminalViewSlashCommand,
} from "./slashCommands";

afterEach(cleanup);

describe("slashCommands grouping and ordering (PRO-211)", () => {
  it("lists TerminalX app commands first, then agent commands, then Skills", () => {
    const items = buildSlashPickerItems({
      harness: "claude",
      query: "",
      snippets: [],
      commands: [
        { name: "mcp", description: "Manage MCP servers", source: "builtin" },
        { name: "agents", description: "Manage sub-agents", source: "builtin" },
        { name: "review", description: "Review a PR", argumentHint: "[pr]", source: "builtin" },
        { name: "tdd", description: "Test-driven development", source: "skill" },
        { name: "clear", description: "CLI clear should be deduplicated", source: "builtin" },
      ],
    });

    const groups = items.map((item) => item.group);
    const firstAgent = groups.indexOf("Claude Code");
    const firstSkill = groups.indexOf("Skills");
    expect(groups[0]).toBe("TerminalX");
    expect(firstAgent).toBeGreaterThan(0);
    expect(firstSkill).toBeGreaterThan(firstAgent);

    const terminalXNames = items.filter((i) => i.group === "TerminalX").map((i) => i.id);
    expect(terminalXNames).toEqual(APP_SLASH_COMMANDS.map((c) => c.name));

    // Interactive commands carry the "opens terminal view" badge.
    expect(items.find((i) => i.id === "mcp")?.badge).toBe("opens terminal view");
    expect(items.find((i) => i.id === "agents")?.badge).toBe("opens terminal view");
    expect(items.find((i) => i.id === "review")?.badge).toBeUndefined();

    // Skills sit under the Skills header, separate from Claude Code commands.
    expect(items.find((i) => i.id === "tdd")?.group).toBe("Skills");
    // /clear appears once under TerminalX, not duplicated under Claude Code.
    expect(items.filter((i) => i.id === "clear")).toHaveLength(1);
  });

  it("groups Codex built-ins, custom prompts and skills under Codex and Skills without Claude-only /fast", () => {
    const items = buildSlashPickerItems({
      harness: "codex",
      query: "",
      snippets: [],
      commands: [
        { name: "permissions", description: "Choose approval policy", source: "builtin" },
        { name: "release", description: "Cut a release", source: "user" },
        { name: "tdd", description: "Red-green-refactor", source: "skill" },
      ],
    });

    const terminalXNames = items.filter((i) => i.group === "TerminalX").map((i) => i.id);
    expect(terminalXNames).not.toContain("fast");
    expect(terminalXNames).toEqual(["clear", "restart", "plan", "compact", "add-dir"]);

    expect(items.find((i) => i.id === "permissions")).toMatchObject({
      group: "Codex",
      badge: "opens terminal view",
    });
    expect(items.find((i) => i.id === "release")).toMatchObject({
      group: "Codex",
      hint: "user",
    });
    expect(items.find((i) => i.id === "tdd")).toMatchObject({ group: "Skills" });
  });

  it("renders group headers and opens terminal view badges in PickerMenu", () => {
    const items = buildSlashPickerItems({
      harness: "claude",
      query: "",
      snippets: [],
      commands: [
        { name: "mcp", description: "Manage MCP servers", source: "builtin" },
        { name: "tdd", description: "Test-driven development", source: "skill" },
      ],
    });
    const onPick = vi.fn();
    render(
      <PickerMenu
        items={items}
        highlighted={0}
        onPick={onPick}
        onHover={vi.fn()}
        title="Commands"
        empty="No matching command"
      />,
    );

    const headers = Array.from(document.querySelectorAll("[data-picker-group]")).map((el) => el.textContent);
    expect(headers).toEqual(["TerminalX", "Claude Code", "Skills"]);
    expect(screen.getByText("opens terminal view")).toBeTruthy();

    fireEvent.mouseDown(screen.getByText("/clear"));
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ id: "clear" }));
  });

  it("identifies app slash commands and terminal-view commands accurately", () => {
    expect(parseAppSlashCommand("/clear")).toEqual({ name: "clear", args: "" });
    expect(parseAppSlashCommand("/add-dir ~/code/other")).toEqual({ name: "add-dir", args: "~/code/other" });
    expect(parseAppSlashCommand("/restart")).toEqual({ name: "restart", args: "" });
    expect(parseAppSlashCommand("/plan")).toEqual({ name: "plan", args: "" });
    expect(parseAppSlashCommand("/fast")).toEqual({ name: "fast", args: "" });
    expect(parseAppSlashCommand("/mcp")).toBeNull();
    expect(parseAppSlashCommand("/clear\nsecond line")).toBeNull();

    for (const cmd of ["mcp", "agents", "hooks", "memory", "permissions", "plugins"]) {
      expect(terminalViewSlashCommand(`/${cmd}`)).toBe(cmd);
      expect(terminalViewSlashCommand(`/${cmd} status`)).toBe(cmd);
    }
    expect(terminalViewSlashCommand("/review")).toBeNull();
    expect(terminalViewSlashCommand("hello /mcp")).toBeNull();
  });
});

describe("PickerMenu match highlight", () => {
  it("marks the typed query in the label and detail without changing their text", () => {
    render(
      <PickerMenu
        items={[{ id: "review", label: "/review", detail: "Review a pull request" }]}
        highlighted={0}
        onPick={vi.fn()}
        onHover={vi.fn()}
        title="Commands"
        empty="None"
        highlight="rev"
      />,
    );
    const option = screen.getByRole("option");
    expect(option.textContent).toBe("/reviewReview a pull request");
    const marks = option.querySelectorAll("mark[data-picker-match]");
    expect(Array.from(marks).map((m) => m.textContent)).toEqual(["rev", "Rev"]);
  });

  it("marks nothing without a query", () => {
    render(
      <PickerMenu items={[{ id: "a", label: "/a", detail: "A" }]} highlighted={0} onPick={vi.fn()} onHover={vi.fn()} title="Commands" empty="None" highlight="" />,
    );
    expect(screen.getByRole("option").querySelector("mark")).toBeNull();
  });
});

describe("slash picker icons", () => {
  function renderPicker(harness: string) {
    const items = buildSlashPickerItems({
      harness,
      query: "",
      snippets: [],
      includeSwarmCommand: true,
      commands: [
        { name: "model", description: "Pick a model", source: "builtin" },
        { name: "ship-it", description: "Ship", source: "plugin" },
        { name: "tdd", description: "Test first", source: "skill" },
      ],
    });
    render(<PickerMenu items={items} highlighted={0} onPick={vi.fn()} onHover={vi.fn()} title="Commands" empty="None" />);
  }

  it("shows the swarm's coordinator bee on the /swarm row only", () => {
    renderPicker("claude");
    const swarm = screen.getByRole("option", { name: /\/swarm/ });
    const bee = swarm.querySelector("[data-testid='slash-icon-swarm-bee']");
    expect(bee).not.toBeNull();
    expect(bee?.querySelector("svg")?.getAttribute("width")).toBe("14");
    expect(bee?.querySelector("svg")?.getAttribute("height")).toBe("14");
    expect(screen.getAllByTestId("slash-icon-swarm-bee")).toHaveLength(1);
  });

  it("shows the agent's logo before the agent group header and nothing on the others", () => {
    renderPicker("codex");
    const agent = document.querySelector("[data-picker-group='Codex']");
    expect(agent?.textContent).toBe("Codex");
    expect(agent?.querySelector("svg[data-agent-id='codex']")).not.toBeNull();
    expect(document.querySelector("[data-picker-group='TerminalX'] svg")).toBeNull();
    expect(document.querySelector("[data-picker-group='Skills'] svg")).toBeNull();
  });

  it("renders an optional group icon in a header", () => {
    render(
      <PickerMenu
        items={[{ id: "a", label: "/a", group: "Group A", groupIcon: <svg data-testid="group-a-icon" /> }]}
        highlighted={0}
        onPick={vi.fn()}
        onHover={vi.fn()}
        title="Commands"
        empty="None"
      />,
    );
    const header = document.querySelector("[data-picker-group='Group A']");
    expect(header?.querySelector("[data-testid='group-a-icon']")).not.toBeNull();
    expect(header?.textContent).toBe("Group A");
  });
});
