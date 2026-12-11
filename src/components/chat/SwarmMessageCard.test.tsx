import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildSwarmCoordinatorPrompt, parseSwarmCommand } from "@/lib/swarmCommand";
import { originalChatHref } from "@/lib/chatLinks";
import type { ToolCall, Turn } from "@/lib/transcript";

vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/browser", () => ({ openBrowserTab: vi.fn() }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd>{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span>{keys.join("")}</span>,
}));

import { parseSwarmChatMessage, swarmPromptCopyText } from "./SwarmMessageCard";
import { TurnBlock } from "./TurnBlock";
import { ToolCallRow } from "./ToolCallRow";

afterEach(cleanup);

function makeTurn(text: string): Turn {
  return {
    key: "t-swarm",
    seq: 1,
    ts: "2026-12-04T12:00:00Z",
    prompt: { text, seq: 1, messageTs: "2026-12-04T12:00:00Z" },
    work: [],
    live: false,
    toolCount: 0,
    editedFiles: 0,
  } as unknown as Turn;
}

describe("SwarmMessageCard clean chat rendering", () => {
  it("renders a /swarm coordinator launch prompt as a clean right-aligned user pill bubble with a quiet Open Swarm link on the assistant turn", () => {
    const parsed = parseSwarmCommand(
      "/swarm Ship Step 3 chat timeline --workers 3 --model claude-sonnet-4-6 --workspace branch --target ssh:gpu-1",
    )!;
    const rawPrompt = buildSwarmCoordinatorPrompt(parsed, {
      swarmId: "swarm-42",
      tabModel: "claude-opus-4-6",
      rootDir: "/repo",
    });

    const { rerender } = render(
      <TurnBlock turn={makeTurn(rawPrompt)} sessionId="s1" cwd="/repo" stream={[]} working={false} />,
    );

    const bubble = screen.getByTestId("swarm-user-bubble");
    expect(screen.queryByTestId("swarm-message-card")).toBeNull();
    expect(screen.getByTestId("swarm-command-tag").textContent).toBe("swarm");
    expect(screen.getByTestId("swarm-goal-title").textContent).toBe("Ship Step 3 chat timeline");
    expect(screen.queryByTestId("swarm-role-badge")).toBeNull();
    expect(screen.queryByTestId("swarm-message-details-toggle")).toBeNull();
    expect(bubble.querySelector("[data-testid='message-time']")).toBeNull();
    expect(bubble.textContent).not.toContain("Coordinator policy:");
    expect(bubble.textContent).not.toContain("Open Swarm");

    // Quiet inline Open Swarm link sits in the assistant region, outside the user bubble.
    const openLink = screen.getByRole("link", { name: "Open Swarm" });
    expect(openLink.getAttribute("href")).toBe("terminalx://swarm/swarm-42");
    expect(screen.getByTestId("turn-open-swarm").contains(openLink)).toBe(true);

    // Once assistant text includes a swarm link of its own, avoid duplicating turn-open-swarm.
    const answeredTurn = {
      ...makeTurn(rawPrompt),
      work: [{ kind: "text", key: "a1", seq: 2, text: "Inspecting the repo. [Open Swarm](terminalx://swarm/swarm-42)" }],
    } as unknown as Turn;
    rerender(<TurnBlock turn={answeredTurn} sessionId="s1" cwd="/repo" stream={[]} working={false} />);
    expect(screen.queryByTestId("turn-open-swarm")).toBeNull();
    expect(originalChatHref(screen.getByRole("link", { name: "Open Swarm" }).getAttribute("href") ?? "")).toBe(
      "terminalx://swarm/swarm-42",
    );
  });

  it("renders raw /swarm <goal> user prompts inside the same clean right-aligned pill bubble", () => {
    render(
      <TurnBlock
        turn={makeTurn("/swarm print 1-1000 through 10 agents")}
        sessionId="s1"
        cwd="/repo"
        stream={[]}
        working={false}
      />,
    );

    expect(screen.queryByTestId("swarm-message-card")).toBeNull();
    expect(screen.getByTestId("swarm-user-bubble")).toBeTruthy();
    expect(screen.getByTestId("swarm-command-tag").textContent).toBe("swarm");
    expect(screen.getByTestId("swarm-goal-title").textContent).toBe("print 1-1000 through 10 agents");
  });

  it("sets the /swarm tag on the goal text's own baseline, as inline text that keeps icon and word together", () => {
    render(<TurnBlock turn={makeTurn("/swarm use swarm for all")} sessionId="s1" cwd="/repo" stream={[]} working={false} />);
    const tag = screen.getByTestId("swarm-command-tag");
    // An inline-flex box takes its baseline from the icon's bottom edge, lifting the word above the goal text.
    expect(tag.className).not.toMatch(/(^|\s)(inline-)?flex(\s|$)/);
    expect(tag.className).toContain("whitespace-nowrap");
    const icon = tag.querySelector("svg")!;
    expect(icon.getAttribute("class")).toContain("inline");
    expect(icon.getAttribute("class")).toContain("align-[-2px]");
    expect(icon.getAttribute("class")).not.toContain("translate-y");
  });

  it("renders worker assignment dispatches cleanly with role badge and collapsed raw brief", () => {
    const rawWorkerPrompt = [
      "You are swarm member chat-composer. Coordinator is @coordinator. Work only in your assigned paths.",
      "Polish the Onyx chat timeline and composer popovers in src/components/chat/*.",
      "Isolated worktree directory: /worktrees/chat-composer",
    ].join("\n");

    render(<TurnBlock turn={makeTurn(rawWorkerPrompt)} sessionId="s1" cwd="/repo" stream={[]} working={false} />);

    const card = screen.getByTestId("swarm-message-card");
    expect(card.getAttribute("data-swarm-message-kind")).toBe("worker_assignment");
    expect(screen.getByTestId("swarm-role-badge").textContent).toBe("@chat-composer");
    expect([...screen.getByTestId("swarm-role-badge").classList].filter((c) => /^(border|ring)(-|$)/.test(c))).toEqual([]);
    expect(screen.getByTestId("swarm-assignment-summary").textContent).toContain("Polish the Onyx chat timeline");
    expect(card.textContent).toContain("Isolated worktree");
    expect(card.textContent).not.toContain("Work only in your assigned paths.");

    fireEvent.click(screen.getByTestId("swarm-message-details-toggle"));
    expect(screen.getByTestId("swarm-message-details").textContent).toContain("Isolated worktree directory: /worktrees/chat-composer");
  });

  it("renders swarm wake prompts as a quiet one-line marker, not a card, with details on demand", () => {
    const wakePrompt = "Swarm wake through sequence 14. Read the board, respond to relevant messages, and continue your assigned work.";
    render(<TurnBlock turn={makeTurn(wakePrompt)} sessionId="s1" stream={[]} working={false} />);

    expect(screen.queryByTestId("swarm-message-card")).toBeNull();
    const marker = screen.getByTestId("swarm-wake-marker");
    expect(marker.getAttribute("data-swarm-message-kind")).toBe("wake");
    expect(screen.getByTestId("swarm-wake-summary").textContent).toBe("Synced board · #14");
    expect(marker.textContent).not.toContain("Read the board, respond to relevant messages");
    expect(marker.textContent).not.toContain("Show details");
    expect(screen.queryByTestId("swarm-message-details")).toBeNull();

    const toggle = screen.getByTestId("swarm-wake-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByTestId("swarm-message-details").textContent).toContain(
      "Read the board, respond to relevant messages",
    );
  });

  it("renders structured swarm board relay lines with sender, mentions, and done badge", () => {
    const relay = "[swarm #9] @verifier -> @coordinator: [done] All Step 3 verification checks passed.";
    render(<TurnBlock turn={makeTurn(relay)} sessionId="s1" stream={[]} working={false} />);

    const card = screen.getByTestId("swarm-message-card");
    expect(card.getAttribute("data-swarm-message-kind")).toBe("relay");
    expect(screen.getByTestId("swarm-role-badge").textContent).toBe("@verifier");
    expect([...screen.getByTestId("swarm-role-badge").classList].filter((c) => /^(border|ring)(-|$)/.test(c))).toEqual([]);
    expect(card.textContent).toContain("Done");
    expect(screen.getByTestId("swarm-relay-summary").textContent).toBe("All Step 3 verification checks passed.");
  });

  it("does not intercept ordinary user messages mentioning swarms", () => {
    expect(parseSwarmChatMessage("Can we launch a swarm for this refactor?")).toBeNull();
    render(<TurnBlock turn={makeTurn("Can we launch a swarm for this refactor?")} sessionId="s1" stream={[]} working={false} />);
    expect(screen.queryByTestId("swarm-message-card")).toBeNull();
    expect(screen.getByText("Can we launch a swarm for this refactor?")).toBeDefined();
  });
});

describe("Swarm MCP tool cards", () => {
  it("renders manage_swarm add/publish_overview cleanly instead of raw JSON call boxes", () => {
    const addCall: ToolCall = {
      callId: "sw-1",
      name: "mcp__terminalx__manage_swarm",
      toolType: "other",
      seq: 2,
      input: {
        action: "add",
        name: "verifier",
        workspace: "share",
        brief: "Run all verification suites on Step 3.",
      },
      result: { text: JSON.stringify({ ok: true, worker: "verifier" }), isError: false },
    };

    render(<ToolCallRow call={addCall} />);
    const card = screen.getByTestId("swarm-manage-tool-card");
    expect(card.textContent).toContain("Spawned worker");
    expect(card.textContent).toContain("@verifier");
    expect(card.textContent).toContain("share");
    expect(card.textContent).not.toContain("raw call");

    fireEvent.click(screen.getByRole("button", { name: /Expand Spawned worker @verifier/ }));
    expect(card.textContent).toContain("Run all verification suites on Step 3.");
  });

  it("renders post_message, read_board, and swarm_wait cleanly", () => {
    const postCall: ToolCall = {
      callId: "sw-2",
      name: "mcp__terminalx__post_message",
      toolType: "other",
      seq: 3,
      input: { text: "@verifier [done] Step 3 committed and verified." },
      result: { text: JSON.stringify({ seq: 15 }), isError: false },
    };
    const readCall: ToolCall = {
      callId: "sw-3",
      name: "read_board",
      toolType: "other",
      seq: 4,
      input: { since: 10 },
      result: {
        text: JSON.stringify({
          messages: [
            { seq: 11, agent: "coordinator", text: "Proceed with Step 3" },
            { seq: 12, agent: "verifier", text: "Standing by" },
          ],
        }),
        isError: false,
      },
    };
    const waitCall: ToolCall = {
      callId: "sw-4",
      name: "swarm_wait",
      toolType: "other",
      seq: 5,
      input: { since: 12, mentions_only: true },
      result: { text: "ok", isError: false },
    };

    render(
      <>
        <ToolCallRow call={postCall} />
        <ToolCallRow call={readCall} />
        <ToolCallRow call={waitCall} />
      </>,
    );

    const post = screen.getByTestId("swarm-post-tool-card");
    expect(post.textContent).toContain("Posted to board");
    expect(post.textContent).toContain("@verifier");
    expect(post.textContent).toContain("Done");
    expect(post.textContent).toContain("Step 3 committed and verified.");

    const read = screen.getByTestId("swarm-read-tool-card");
    expect(read.textContent).toContain("Read swarm board");
    expect(read.textContent).toContain("2 messages");
    fireEvent.click(screen.getByRole("button", { name: /Expand swarm board read/ }));
    expect(read.textContent).toContain("@coordinator");
    expect(read.textContent).toContain("Proceed with Step 3");

    const wait = screen.getByTestId("swarm-wait-tool-card");
    expect(wait.textContent).toContain("Waited on swarm board");
    expect(wait.textContent).toContain("mentions · since #12");
  });

  it("humanizes ToolSearch deferred swarm tool discovery while keeping raw query expandable", () => {
    const searchCall: ToolCall = {
      callId: "ts-1",
      name: "ToolSearch",
      toolType: "other",
      seq: 2,
      input: {
        query: "select:mcp__terminalx__manage_swarm,mcp__terminalx__post_message,mcp__terminalx__read_board,mcp__terminalx__swarm_wait",
      },
      result: { text: "Loaded 4 tools", isError: false },
    };

    render(<ToolCallRow call={searchCall} />);
    const card = screen.getByTestId("tool-search-card");
    expect(card.textContent).toContain("Loaded swarm tools");
    expect(card.textContent).not.toContain("select:mcp__terminalx__");

    fireEvent.click(screen.getByRole("button", { name: /Expand Loaded swarm tools/ }));
    expect(card.textContent).toContain("select:mcp__terminalx__manage_swarm");
    expect(card.textContent).toContain("Loaded 4 tools");
  });
});

describe("swarmPromptCopyText", () => {
  it("returns a typed /swarm command exactly as typed", () => {
    const typed = "/swarm 'quoted goal' --workers 2\n--target ssh:gpu-1";
    expect(swarmPromptCopyText(typed)).toBe(typed);
  });

  it("rebuilds the command from a coordinator launch payload, never copying its instructions", () => {
    const parsed = parseSwarmCommand('/swarm Ship Step 3 --workers 3 --model claude-sonnet-4-6 --workspace branch --target ssh:gpu-1 --title "Step three"')!;
    const payload = buildSwarmCoordinatorPrompt(parsed, { swarmId: "swarm-42", tabModel: "claude-opus-4-6", rootDir: "/repo" });
    const copied = swarmPromptCopyText(payload);
    expect(copied).toBe('/swarm Ship Step 3 --workers 3 --model claude-sonnet-4-6 --workspace branch --target ssh:gpu-1 --title "Step three"');
    expect(copied).not.toContain("Coordinator policy");
    // The rebuilt command parses back to the same launch.
    expect(parseSwarmCommand(copied)).toEqual(parsed);
  });

  it("leaves non-swarm text alone", () => {
    expect(swarmPromptCopyText("hello")).toBe("hello");
  });
});
