import type { ToolCall, Turn } from "./transcript";

export const SWARM_MCP_TOOLS = [
  "manage_swarm",
  "post_message",
  "read_board",
  "swarm_wait",
  "swarm",
] as const;

export type SwarmMcpToolName = (typeof SWARM_MCP_TOOLS)[number];

const SWARM_TOOL_SET: ReadonlySet<string> = new Set(SWARM_MCP_TOOLS);

/** Normalize prefixed swarm tool names (`mcp__terminalx__manage_swarm`, `mcp.manage_swarm`, etc.). */
export function swarmMcpToolName(name: string): SwarmMcpToolName | null {
  let candidate = name.trim();
  for (const prefix of ["mcp__terminalx__", "terminalx__", "terminalx.", "terminalx/", "mcp."]) {
    if (candidate.startsWith(prefix)) {
      candidate = candidate.slice(prefix.length);
      break;
    }
  }
  return SWARM_TOOL_SET.has(candidate) ? (candidate as SwarmMcpToolName) : null;
}

/** Previous coordinator prompts requested this Markdown suffix on every update.
 * Only strip the generated action, leaving other links and code examples alone. */
export function swarmUpdate(text: string): { text: string; id?: string } {
  if (!text.includes("terminalx://swarm/")) return { text };
  let id: string | undefined;
  let fence = "";
  const lines = text.split("\n").map((line) => {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) fence = marker;
    else if (fence && marker?.startsWith(fence) && line.trim() === marker) fence = "";
    if (fence || marker || /^(?: {4}|\t)/.test(line)) return line;
    // Preserve literal Markdown in inline code and nonstandard board links.
    return line.replace(/`+[^`]*`+|(?:^|[ \t])\[Open Swarm\]\(terminalx:\/\/swarm\/([\w.-]+)\)(?=[\s.,!?;:…]|$)/gi, (match, board?: string) => {
      if (!board) return match;
      id = board;
      return "";
    });
  });
  return id ? { text: lines.join("\n").trimEnd(), id } : { text };
}

export function streamedSwarmId(stream: readonly { kind: string; text: string }[]): string | undefined {
  for (let i = stream.length - 1; i >= 0; i--) {
    if (stream[i].kind !== "text") continue;
    const id = swarmUpdate(stream[i].text).id;
    if (id) return id;
  }
}

export function swarmLaunchId(prompt: string): string | undefined {
  return /^\s*You are `?@coordinator`? for swarm `?([\w.-]+)`?\s*\(/i.exec(prompt)?.[1];
}

/** Preserve every paragraph of the goal, excluding only generated launch sections. */
export function swarmLaunchGoal(prompt: string): string | undefined {
  if (!swarmLaunchId(prompt)) return;
  const header = /^Goal:[ \t]*/m.exec(prompt);
  if (!header) return;
  const body = prompt.slice(header.index + header[0].length).replaceAll("\r\n", "\n");
  const policy = body.lastIndexOf("\n\nCoordinator policy:");
  const beforePolicy = policy < 0 ? body : body.slice(0, policy);
  const config = beforePolicy.lastIndexOf("\n\nLaunch configuration:\n- ");
  return (config < 0 ? beforePolicy : beforePolicy.slice(0, config)).trim() || undefined;
}

function boardId(value: unknown): string | undefined {
  if (!value || typeof value !== "object") return;
  const obj = value as Record<string, unknown>;
  const id = obj.swarmId ?? obj.swarm_id;
  return typeof id === "string" && /^[\w.-]+$/.test(id.trim()) ? id.trim() : undefined;
}

function resultBoardId(call: ToolCall): string | undefined {
  const result = call.result?.text?.trim();
  if (result?.startsWith("{")) {
    try { return boardId(JSON.parse(result)); } catch { /* Plain tool output. */ }
  }
}

// Immutable turns are reused during streaming. Never parse old tool results
// again just because a new message arrived or the list window changed.
const boardHints = new WeakMap<Turn, { id?: string; related: boolean }>();

function boardHint(turn: Turn) {
  const cached = boardHints.get(turn);
  if (cached) return cached;
  let id = turn.prompt && swarmLaunchId(turn.prompt.text);
  let related = !!id || /^Swarm wake through sequence \d+\./i.test(turn.prompt?.text ?? "");
  for (const item of turn.work) {
    if (item.kind === "text") id = swarmUpdate(item.text).id ?? id;
    if (item.kind !== "tool" && item.kind !== "tool_group") continue;
    for (const call of item.kind === "tool" ? [item.call] : item.calls) {
      if (!swarmMcpToolName(call.name)) continue;
      related = true;
      id = boardId(call.input) ?? id ?? resultBoardId(call);
    }
  }
  if (turn.finalText) id = swarmUpdate(turn.finalText).id ?? id;
  const hint = { id, related };
  boardHints.set(turn, hint);
  return hint;
}

/** Place one board action after the latest related reply, even if its launch
 * is off screen. A completed exchange never lends its board to ordinary chat. */
export function latestSwarmLink(turns: readonly Turn[]): { turn: Turn; id: string } | undefined {
  let latest: { turn: Turn; id: string } | undefined;
  for (const turn of turns) {
    const hint = boardHint(turn);
    if (hint.id) latest = { turn, id: hint.id };
    else if (latest && (hint.related || (latest.turn.completed?.status === "aborted" &&
      latest.turn.agent === turn.agent && !turn.prompt?.bot && !turn.prompt?.withdrawn && !turn.prompt?.replaced))) {
      latest = { turn, id: latest.id };
    }
  }
  return latest;
}
