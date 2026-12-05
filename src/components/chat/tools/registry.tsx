import { Component, type ErrorInfo, type ReactNode } from "react";
import type { ToolCall } from "@/lib/transcript";
import type { ToolCardProps, ToolCardRenderer } from "./types";
import { extractTodos, TodoCard } from "./TodoCard";
import { SubagentCard, TaskToolCard } from "./SubagentCard";
import { WebFetchCard, WebSearchCard } from "./WebToolCards";
import { GrepCard, ImageGenCard, ImageReadCard, isImagePath } from "./SearchAndMediaCards";
import { BashOutputCard, ScheduleWakeupCard, SendMessageCard, SkillCard, ToolSearchCard } from "./OneLineToolCards";
import {
  AskUserQuestionCard,
  DiffCommentsCard,
  OpenBrowserTabCard,
  ProgressCard,
  TerminalOutputCard,
  terminalxMcpToolName,
  WorkspaceDiffCard,
} from "./TerminalxMcpCards";
import { ArtifactPublishedCard } from "./ArtifactPublishedCard";
import {
  ManageSwarmToolCard,
  swarmMcpToolName,
  SwarmPostMessageCard,
  SwarmReadBoardCard,
  SwarmWaitCard,
} from "./SwarmToolCards";

const REGISTRY = new Map<string, ToolCardRenderer>();

/** Register a specialized renderer for one or more exact tool names. */
export function registerToolRenderer(names: string | readonly string[], renderer: ToolCardRenderer): void {
  const list = typeof names === "string" ? [names] : names;
  for (const name of list) {
    REGISTRY.set(name, renderer);
  }
}

/** Unregister a tool renderer (primarily for tests). */
export function unregisterToolRenderer(name: string): void {
  REGISTRY.delete(name);
}

/** Look up an exact-name renderer from the registry. */
export function getToolRenderer(name: string): ToolCardRenderer | null {
  return REGISTRY.get(name) ?? null;
}

/** Resolve the specialized card renderer for a tool call, including image reads and MCP image generation. */
export function resolveToolRenderer(call: ToolCall): ToolCardRenderer | null {
  const exact = getToolRenderer(call.name);
  if (exact) {
    if (exact === TodoCard && !extractTodos(call.input)?.length) return null;
    return exact;
  }

  const txTool = terminalxMcpToolName(call.name);
  if (txTool) {
    const mapped = getToolRenderer(`mcp__terminalx__${txTool}`);
    if (mapped) return mapped;
  }

  const swarmTool = swarmMcpToolName(call.name);
  if (swarmTool) {
    const mapped = getToolRenderer(`mcp__terminalx__${swarmTool}`);
    if (mapped) return mapped;
  }

  if (call.name === "Read" || call.name === "read_file") {
    const input = call.input && typeof call.input === "object" ? (call.input as Record<string, unknown>) : null;
    const filePath = typeof input?.file_path === "string" ? input.file_path : typeof input?.path === "string" ? input.path : null;
    if (isImagePath(filePath) || (call.result?.images?.length ?? 0) > 0) {
      return ImageReadCard;
    }
  }

  if (/image.*gen|gen.*image|create_image/i.test(call.name)) {
    return ImageGenCard;
  }

  return null;
}

/**
 * Per-tool React error boundary (PRO-227). Any render exception thrown by a
 * specialized card isolates that tool call and falls back cleanly to the
 * generic `ToolCallRow` instead of breaking the transcript.
 */
export class ToolErrorBoundary extends Component<
  { callKey: string; fallback: ReactNode; children: ReactNode },
  { failedKey: string | null }
> {
  state = { failedKey: null as string | null };

  static getDerivedStateFromError(): { failedKey: string } {
    return { failedKey: "__error__" };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo) {
    this.setState({ failedKey: this.props.callKey });
  }

  render() {
    if (this.state.failedKey !== null && (this.state.failedKey === "__error__" || this.state.failedKey === this.props.callKey)) {
      return this.props.fallback;
    }
    return this.props.children;
  }
}

// Register built-in specialized tool renderers.
registerToolRenderer("TodoWrite", TodoCard);
registerToolRenderer(["Task", "Agent", "spawn_agent"], SubagentCard);
registerToolRenderer(["TaskCreate", "TaskUpdate", "TaskList", "TaskGet", "TaskOutput", "TaskStop"], TaskToolCard);
registerToolRenderer(["WebSearch", "web_search", "web.search"], WebSearchCard);
registerToolRenderer("WebFetch", WebFetchCard);
registerToolRenderer(["Grep", "grep"], GrepCard);
registerToolRenderer(["GenerateImage", "generate_image", "ImageGeneration", "image_generation"], ImageGenCard);
registerToolRenderer("BashOutput", BashOutputCard);
registerToolRenderer("Skill", SkillCard);
registerToolRenderer("ScheduleWakeup", ScheduleWakeupCard);
registerToolRenderer("SendMessage", SendMessageCard);
registerToolRenderer(["ToolSearch", "tool_search"], ToolSearchCard);
// Built-in TerminalX MCP tool renderers (PRO-229).
registerToolRenderer(["mcp__terminalx__update_progress", "update_progress"], ProgressCard);
registerToolRenderer(["mcp__terminalx__workspace_diff", "workspace_diff"], WorkspaceDiffCard);
registerToolRenderer(["mcp__terminalx__terminal_output", "terminal_output"], TerminalOutputCard);
registerToolRenderer(["mcp__terminalx__diff_comments", "diff_comments"], DiffCommentsCard);
registerToolRenderer(["mcp__terminalx__open_browser_tab", "open_browser_tab"], OpenBrowserTabCard);
registerToolRenderer(["mcp__terminalx__ask_user_question", "ask_user_question"], AskUserQuestionCard);
// Local artifact publish chat card (PRO-245).
registerToolRenderer("terminalx.artifact.publish", ArtifactPublishedCard);
// Swarm coordination MCP tool cards.
registerToolRenderer(["mcp__terminalx__manage_swarm", "manage_swarm", "mcp__terminalx__swarm", "swarm"], ManageSwarmToolCard);
registerToolRenderer(["mcp__terminalx__post_message", "post_message"], SwarmPostMessageCard);
registerToolRenderer(["mcp__terminalx__read_board", "read_board"], SwarmReadBoardCard);
registerToolRenderer(["mcp__terminalx__swarm_wait", "swarm_wait"], SwarmWaitCard);

export type { ToolCardProps, ToolCardRenderer };
