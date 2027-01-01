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

const SWARM_URL_PREFIX = "terminalx://swarm/";
const SWARM_FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const SWARM_INDENTED_RE = /^(?: {4}|\t)/;
const SWARM_UPDATE_RE = /`+[^`]*`+|(?:^|[ \t])\[Open Swarm\]\(terminalx:\/\/swarm\/([\w.-]+)\)(?=[\s.,!?;:…]|$)/gi;
const SWARM_CACHE_MIN_LEN = 4096;
const SWARM_CACHE_MAX_ENTRIES = 4;

interface SwarmScanCheckpoint {
  text: string;
  /** Start of the final (possibly incomplete) line in `text`; all earlier lines are immutable. */
  scanPos: number;
  hasLowerPrefix: boolean;
  fence: string;
  id: string | undefined;
  edits: ReadonlyArray<[number, number, string]>;
  lastResult: { text: string; id?: string };
}

const swarmScanCache: SwarmScanCheckpoint[] = [];

function storeSwarmCheckpoint(entry: SwarmScanCheckpoint, replaceIndex: number): void {
  if (replaceIndex >= 0) {
    swarmScanCache.splice(replaceIndex, 1);
  } else if (swarmScanCache.length >= SWARM_CACHE_MAX_ENTRIES) {
    swarmScanCache.pop();
  }
  swarmScanCache.unshift(entry);
}

function advanceSwarmFenceTo(text: string, from: number, target: number, fence: string): string {
  const len = text.length;
  let pos = from;
  let nextTick = -2;
  let nextTilde = -2;
  while (pos < target) {
    if (nextTick === -2) nextTick = text.indexOf("```", pos);
    else if (nextTick >= 0 && nextTick < pos) nextTick = text.indexOf("```", pos);
    if (nextTilde === -2) nextTilde = text.indexOf("~~~", pos);
    else if (nextTilde >= 0 && nextTilde < pos) nextTilde = text.indexOf("~~~", pos);

    let hit: number;
    if (!fence) {
      if (nextTick < 0 && nextTilde < 0) break;
      hit = nextTick < 0 ? nextTilde : nextTilde < 0 ? nextTick : Math.min(nextTick, nextTilde);
    } else {
      hit = fence[0] === "`" ? nextTick : nextTilde;
      if (hit < 0) break;
    }
    if (hit >= target) break;

    const fls = hit === 0 ? 0 : text.lastIndexOf("\n", hit - 1) + 1;
    const fnl = text.indexOf("\n", hit);
    const fle = fnl < 0 ? len : fnl;
    const fline = text.slice(fls, fle);
    const marker = SWARM_FENCE_RE.exec(fline)?.[1];
    if (marker && !fence) fence = marker;
    else if (fence && marker?.startsWith(fence) && fline.trim() === marker) fence = "";
    pos = fnl < 0 ? len : fnl + 1;
  }
  return fence;
}

function isJsWhitespaceCode(text: string, index: number): boolean {
  const c = text.charCodeAt(index);
  if (c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 11 || c === 0xa0) return true;
  return c > 127 && /\s/.test(text[index]);
}

function buildSwarmEditedText(text: string, edits: ReadonlyArray<[number, number, string]>): string {
  const len = text.length;
  if (edits.length === 1) {
    const [ls, le, replaced] = edits[0];
    // Trim trailing whitespace on the flat source slice before concatenating so
    // callers do not pay an extra full-string flatten on `.trimEnd()`.
    let tailEnd = len;
    while (tailEnd > le && isJsWhitespaceCode(text, tailEnd - 1)) tailEnd--;
    if (tailEnd === le) {
      const trimmedReplaced = replaced.trimEnd();
      if (trimmedReplaced === "") return text.slice(0, ls).trimEnd();
      return ls === 0 ? trimmedReplaced : text.slice(0, ls) + trimmedReplaced;
    }
    if (ls === 0 && replaced === "") return text.slice(le, tailEnd);
    return (ls === 0 ? "" : text.slice(0, ls)) + replaced + text.slice(le, tailEnd);
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const [ls, le, replaced] of edits) {
    if (ls > cursor) parts.push(text.slice(cursor, ls));
    parts.push(replaced);
    cursor = le;
  }
  if (cursor < len) parts.push(text.slice(cursor));
  return parts.join("").trimEnd();
}

/** Previous coordinator prompts requested this Markdown suffix on every update.
 * Only strip the generated action, leaving other links and code examples alone. */
export function swarmUpdate(text: string): { text: string; id?: string } {
  const len = text.length;

  // Check if `text` is an exact hit or verified append-only continuation of a cached stream.
  let cached: SwarmScanCheckpoint | null = null;
  let cachedIndex = -1;
  if (len >= SWARM_CACHE_MIN_LEN) {
    for (let idx = 0; idx < swarmScanCache.length; idx++) {
      const entry = swarmScanCache[idx];
      if (text === entry.text) return entry.lastResult;
      if (len >= entry.text.length && text.slice(0, entry.text.length) === entry.text) {
        cached = entry;
        cachedIndex = idx;
        break;
      }
    }
  }

  let startPos = 0;
  let hasLowerPrefix = false;
  let fence = "";
  let id: string | undefined;
  let edits: Array<[number, number, string]> = [];
  let editsOwned = true;

  if (cached) {
    startPos = cached.scanPos;
    hasLowerPrefix = cached.hasLowerPrefix;
    fence = cached.fence;
    id = cached.id;
    edits = cached.edits as Array<[number, number, string]>;
    editsOwned = false;
  } else if (len < SWARM_CACHE_MIN_LEN) {
    if (!text.includes(SWARM_URL_PREFIX)) return { text };
    hasLowerPrefix = true;
  }

  const lastNl = text.lastIndexOf("\n");
  const lastLineStart = lastNl + 1;
  const shouldCache = len >= SWARM_CACHE_MIN_LEN;

  // Track whether the lowercase `terminalx://swarm/` prefix has appeared in complete lines
  // (before `lastLineStart`) vs on the trailing line, matching the original early-exit gate.
  let cpHasLowerPrefix = hasLowerPrefix;
  if (!cpHasLowerPrefix && startPos < lastLineStart) {
    const found = text.indexOf(SWARM_URL_PREFIX, startPos);
    if (found >= 0 && found < lastLineStart) cpHasLowerPrefix = true;
  }
  const hasAnyLowerPrefix =
    cpHasLowerPrefix || (lastLineStart < len && text.indexOf(SWARM_URL_PREFIX, lastLineStart) >= 0);

  // Locate candidate lines containing a case-insensitive `terminalx://swarm/` URL in `[startPos, len)`.
  const candidateLines: Array<[number, number]> = [];
  if (hasAnyLowerPrefix || shouldCache) {
    let searchPos = startPos;
    while (searchPos < len) {
      const sep = text.indexOf("://", searchPos);
      if (sep < 0) break;
      if (sep >= 9 && sep + 9 <= len) {
        const before = text.charCodeAt(sep - 1);
        if ((before === 120 || before === 88) && text.slice(sep - 9, sep + 9).toLowerCase() === SWARM_URL_PREFIX) {
          const ls = sep - 9 === 0 ? 0 : text.lastIndexOf("\n", sep - 10) + 1;
          const nl = text.indexOf("\n", sep + 9);
          const le = nl < 0 ? len : nl;
          if (ls >= startPos) candidateLines.push([ls, le]);
          searchPos = nl < 0 ? len : nl + 1;
          continue;
        }
      }
      searchPos = sep + 3;
    }
  }

  // Advance fence state across complete lines before `lastLineStart`, processing any candidate lines along the way.
  let fencePos = startPos;
  let cpCaptured = false;
  let cpFence = fence;
  let cpId = id;
  let cpEdits: ReadonlyArray<[number, number, string]> = edits;

  const captureCheckpoint = () => {
    cpCaptured = true;
    cpFence = fence;
    cpId = id;
    cpEdits = editsOwned ? edits.slice() : edits;
  };

  for (let c = 0; c < candidateLines.length; c++) {
    const [ls, le] = candidateLines[c];
    if (!cpCaptured && ls >= lastLineStart) {
      if (shouldCache && fencePos < lastLineStart) {
        fence = advanceSwarmFenceTo(text, fencePos, lastLineStart, fence);
        fencePos = lastLineStart;
      }
      captureCheckpoint();
    }
    if (fencePos < ls) {
      fence = advanceSwarmFenceTo(text, fencePos, ls, fence);
      fencePos = ls;
    }

    const line = text.slice(ls, le);
    const marker = SWARM_FENCE_RE.exec(line)?.[1];
    if (marker && !fence) fence = marker;
    else if (fence && marker?.startsWith(fence) && line.trim() === marker) fence = "";
    fencePos = le < len ? le + 1 : len;

    if (fence || marker || SWARM_INDENTED_RE.test(line)) continue;
    // Preserve literal Markdown in inline code and nonstandard board links.
    SWARM_UPDATE_RE.lastIndex = 0;
    const replaced = line.replace(SWARM_UPDATE_RE, (match, board?: string) => {
      if (!board) return match;
      id = board;
      return "";
    });
    if (replaced !== line) {
      if (!editsOwned) {
        edits = edits.slice();
        editsOwned = true;
      }
      edits.push([ls, le, replaced]);
    }
  }

  if (!cpCaptured) {
    if (shouldCache && fencePos < lastLineStart) {
      fence = advanceSwarmFenceTo(text, fencePos, lastLineStart, fence);
    }
    captureCheckpoint();
  }

  const result = hasAnyLowerPrefix && id
    ? { text: buildSwarmEditedText(text, edits), id }
    : { text };

  if (shouldCache) {
    storeSwarmCheckpoint(
      {
        text,
        scanPos: lastLineStart,
        hasLowerPrefix: cpHasLowerPrefix,
        fence: cpFence,
        id: cpId,
        edits: cpEdits,
        lastResult: result,
      },
      cachedIndex,
    );
  }

  return result;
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
