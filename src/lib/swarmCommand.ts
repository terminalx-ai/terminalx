/**
 * `/swarm` Slash-Command Parser & Live Swarm Bootstrapper (PRO-616).
 *
 * Mirrors `src/lib/goalCommand.ts` conventions so typing
 * `/swarm Build X with parallel workers --workers 3 --model claude-sonnet-4-6 --target ssh:gpu-1`
 * parses cleanly into `{ goal, workerCount?, model?, machineTarget?, title? }`
 * and bootstraps a live swarm session via `createSwarm`.
 */

import { useSyncExternalStore } from "react";
import type { SwarmMachineTarget } from "@/lib/swarmBoard";
import {
  addSwarmWorker,
  createSwarm,
  getSwarmSnapshot,
  type SwarmSnapshot,
  type SwarmWorkspaceMode,
} from "@/lib/swarmClient";

export const SWARM_LAUNCHED_EVENT = "terminalx:swarm-launched";

let activeSwarmId: string | null = null;
let pendingSwarmOpen = false;
const activeSwarmListeners = new Set<() => void>();

export function getActiveSwarmId(): string | null {
  return activeSwarmId;
}

export function setActiveSwarmId(swarmId: string | null): void {
  if (activeSwarmId === swarmId) return;
  activeSwarmId = swarmId;
  for (const listener of activeSwarmListeners) {
    listener();
  }
}

export function subscribeActiveSwarmId(listener: () => void): () => void {
  activeSwarmListeners.add(listener);
  return () => {
    activeSwarmListeners.delete(listener);
  };
}

export function useActiveSwarmId(): string | null {
  return useSyncExternalStore(subscribeActiveSwarmId, getActiveSwarmId, () => null);
}

/**
 * Consume the one-shot flag set when `/swarm` launches a new swarm so a freshly
 * mounted `RunView` opens directly onto the Swarm Board tab.
 */
export function consumePendingSwarmOpen(): boolean {
  if (!pendingSwarmOpen) return false;
  pendingSwarmOpen = false;
  return true;
}

/**
 * Mark a newly bootstrapped swarm as active and dispatch a window event so
 * orchestration views (e.g. `RunView`) can open the live Swarm Board.
 */
export function notifySwarmLaunched(snapshot: SwarmSnapshot): void {
  pendingSwarmOpen = true;
  setActiveSwarmId(snapshot.swarmId);
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent<SwarmSnapshot>(SWARM_LAUNCHED_EVENT, { detail: snapshot }));
  }
}

export const MAX_SWARM_WORKERS = 16;

export interface ParsedSwarmCommand {
  goal: string;
  workerCount?: number;
  model?: string;
  coordinatorModel?: string;
  workspaceMode?: SwarmWorkspaceMode;
  machineTarget?: SwarmMachineTarget;
  title?: string;
}

function parseWorkspaceModeToken(raw: string): SwarmWorkspaceMode | undefined {
  const lower = raw.trim().toLowerCase();
  if (lower === "inherit" || lower === "share" || lower === "branch") {
    return lower;
  }
  return undefined;
}

/**
 * Parse a machine target token such as:
 * - `local` -> `{ kind: "local", hostId: "local" }`
 * - `ssh:gpu-host-1` -> `{ kind: "ssh", hostId: "gpu-host-1" }`
 * - `vm:eu-box` / `cloud-vm:eu-box` -> `{ kind: "cloud-vm", hostId: "eu-box" }`
 */
export function parseMachineTargetToken(raw: string): SwarmMachineTarget | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lower = trimmed.toLowerCase();
  if (lower === "local") {
    return { kind: "local", hostId: "local" };
  }
  if (lower.startsWith("local:")) {
    const hostId = trimmed.slice("local:".length).trim() || "local";
    return { kind: "local", hostId };
  }
  if (lower.startsWith("ssh:")) {
    const hostId = trimmed.slice("ssh:".length).trim();
    return hostId ? { kind: "ssh", hostId } : undefined;
  }
  if (lower.startsWith("cloud-vm:")) {
    const hostId = trimmed.slice("cloud-vm:".length).trim();
    return hostId ? { kind: "cloud-vm", hostId } : undefined;
  }
  if (lower.startsWith("vm:")) {
    const hostId = trimmed.slice("vm:".length).trim();
    return hostId ? { kind: "cloud-vm", hostId } : undefined;
  }
  // Unprefixed non-local identifier defaults to SSH host target.
  return { kind: "ssh", hostId: trimmed };
}

/** Tokenize arguments preserving double- and single-quoted substrings. */
function tokenizeArgs(raw: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escaping = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaping) {
      current += ch;
      escaping = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

/**
 * Parse a `/swarm` slash command.
 *
 * Returns `null` for non-`/swarm` messages (including `/swarms` or plain text).
 * A bare `/swarm` returns `{ goal: "" }` (mirroring `goalCommand("/goal") === ""`).
 *
 * Supported optional flags (in `--flag value` or `--flag=value` form):
 * - `--workers <N>` / `-w <N>` (integer worker count)
 * - `--model <id>` / `-m <id>` (default worker model hint)
 * - `--coordinator-model <id>` (explicit coordinator model override)
 * - `--workspace <inherit|share|branch>` (worker workspace mode hint)
 * - `--target <local|ssh:host|vm:host|cloud-vm:host>` / `--machine <...>` / `-t <...>`
 * - `--title <text>`
 */
export function parseSwarmCommand(text: string): ParsedSwarmCommand | null {
  const match = /^\/swarm(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;

  const rest = (match[1] ?? "").trim();
  if (!rest) {
    return { goal: "" };
  }

  const tokens = tokenizeArgs(rest);
  const goalParts: string[] = [];
  let workerCount: number | undefined;
  let model: string | undefined;
  let coordinatorModel: string | undefined;
  let workspaceMode: SwarmWorkspaceMode | undefined;
  let machineTarget: SwarmMachineTarget | undefined;
  let title: string | undefined;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    const eqIndex = token.indexOf("=");
    const hasInlineValue = token.startsWith("--") && eqIndex > 2;
    const flag = (hasInlineValue ? token.slice(0, eqIndex) : token).toLowerCase();
    const takeValue = (): string | undefined => {
      if (hasInlineValue) return token.slice(eqIndex + 1);
      if (i + 1 < tokens.length) {
        i += 1;
        return tokens[i];
      }
      return undefined;
    };

    if (flag === "--workers" || flag === "-w") {
      const rawVal = takeValue();
      if (rawVal !== undefined && /^-?\d+$/.test(rawVal.trim())) {
        workerCount = Number.parseInt(rawVal.trim(), 10);
      } else {
        workerCount = Number.NaN;
      }
      continue;
    }

    if (flag === "--model" || flag === "-m") {
      const rawVal = takeValue()?.trim();
      if (rawVal) model = rawVal;
      continue;
    }

    if (flag === "--coordinator-model") {
      const rawVal = takeValue()?.trim();
      if (rawVal) coordinatorModel = rawVal;
      continue;
    }

    if (flag === "--workspace") {
      const rawVal = takeValue();
      if (rawVal) {
        const parsed = parseWorkspaceModeToken(rawVal);
        if (parsed) workspaceMode = parsed;
      }
      continue;
    }

    if (flag === "--target" || flag === "--machine" || flag === "-t") {
      const rawVal = takeValue();
      if (rawVal) {
        const parsed = parseMachineTargetToken(rawVal);
        if (parsed) machineTarget = parsed;
      }
      continue;
    }

    if (flag === "--title") {
      const rawVal = takeValue()?.trim();
      if (rawVal) title = rawVal;
      continue;
    }

    goalParts.push(token);
  }

  const result: ParsedSwarmCommand = {
    goal: goalParts.join(" ").trim(),
  };
  if (workerCount !== undefined) result.workerCount = workerCount;
  if (model !== undefined) result.model = model;
  if (coordinatorModel !== undefined) result.coordinatorModel = coordinatorModel;
  if (workspaceMode !== undefined) result.workspaceMode = workspaceMode;
  if (machineTarget !== undefined) result.machineTarget = machineTarget;
  if (title !== undefined) result.title = title;
  return result;
}

/** Validate a `/swarm` message before submission (mirroring `goalCommandProblem`). */
export function swarmCommandProblem(
  text: string,
  hasAttachments = false,
): "empty" | "invalid_workers" | null {
  const parsed = parseSwarmCommand(text);
  if (parsed === null) return null;
  if (
    parsed.workerCount !== undefined &&
    (!Number.isInteger(parsed.workerCount) ||
      parsed.workerCount < 1 ||
      parsed.workerCount > MAX_SWARM_WORKERS)
  ) {
    return "invalid_workers";
  }
  if (!parsed.goal && !hasAttachments) {
    return "empty";
  }
  return null;
}

/** Derive a concise human-readable swarm title from a `/swarm` goal. */
export function deriveSwarmTitle(goal: string, explicitTitle?: string): string {
  if (explicitTitle?.trim()) return explicitTitle.trim();
  const singleLine = goal.replace(/\s+/g, " ").trim();
  if (!singleLine) return "Untitled Swarm";
  if (singleLine.length <= 56) return singleLine;
  return `${singleLine.slice(0, 55).trimEnd()}…`;
}

export interface SwarmCoordinatorPromptContext {
  swarmId: string;
  tabModel?: string | null;
  title?: string;
  rootDir?: string;
}

/**
 * Build the host-backed `@coordinator` prompt dispatched to the active agent tab
 * when the user launches `/swarm <goal>` (AntiMatter V2 coordinator policy).
 */
export function buildSwarmCoordinatorPrompt(
  parsed: ParsedSwarmCommand,
  context: SwarmCoordinatorPromptContext,
): string {
  const title = deriveSwarmTitle(parsed.goal, parsed.title ?? context.title);
  const swarmLink = `[Open Swarm](terminalx://swarm/${context.swarmId})`;
  const coordinatorModel = parsed.coordinatorModel ?? context.tabModel?.trim() ?? "";

  const hints: string[] = [];
  if (parsed.workerCount !== undefined) {
    hints.push(`- Target worker count: ${parsed.workerCount}`);
  }
  if (parsed.model) {
    hints.push(`- Requested worker model: \`${parsed.model}\``);
  }
  if (coordinatorModel) {
    hints.push(`- Coordinator model: \`${coordinatorModel}\``);
  }
  if (parsed.workspaceMode) {
    hints.push(`- Requested worker workspace mode: \`${parsed.workspaceMode}\``);
  }
  if (parsed.machineTarget) {
    const targetLabel =
      parsed.machineTarget.kind === "local"
        ? parsed.machineTarget.hostId || "local"
        : `${parsed.machineTarget.kind}:${parsed.machineTarget.hostId}`;
    hints.push(`- Requested machine target: \`${targetLabel}\``);
  }
  if (context.rootDir) {
    hints.push(`- Repository root: \`${context.rootDir}\``);
  }

  const lines = [
    `You are \`@coordinator\` for swarm \`${context.swarmId}\` (${title}). ${swarmLink}`,
    "",
    `Goal: ${parsed.goal || "(see attached context)"}`,
    ...(hints.length > 0 ? ["", "Launch configuration:", ...hints] : []),
    "",
    "Coordinator policy:",
    "1. Inspect the project structure, relevant files, and tests before creating workers so the work splits cleanly.",
    "2. Manage the swarm exclusively with the swarm tools: `manage_swarm`, `post_message`, `read_board`, and `swarm_wait`. Never spawn raw agent CLIs, ad-hoc subprocesses, or standalone sessions outside `manage_swarm`.",
    "3. Spawn focused workers with `manage_swarm(action: \"add\", ...)` using clear role names and strictly non-overlapping file ownership plus concrete verification criteria in each brief.",
    "4. Publish structured goal, task, and thread facts to the live board via `manage_swarm(action: \"publish_overview\", overview: { version: 1, goal, tasks, threads })` and update task states (`queued` | `active` | `blocked` | `review` | `done` | `failed`) as verified progress occurs.",
    "5. Coordinate on the board via `post_message`, read updates via `read_board`, and park with `swarm_wait` while waiting for workers instead of polling.",
    `6. Include the live board link (${swarmLink}) when summarizing status or final results for the user.`,
  ];

  return lines.join("\n");
}

export interface BootstrapSwarmOptions {
  rootDir: string;
  title?: string;
  defaultModel?: string;
  coordinatorModel?: string;
  sessionId?: string;
  tabId?: string;
  workspaceMode?: SwarmWorkspaceMode;
  workerBriefs?: string[];
}

/**
 * Parse a `/swarm <goal>` command and bootstrap a live swarm session via `createSwarm`.
 * When `--workers <N>` or `workerBriefs` are specified, registers initial workers and
 * returns the refreshed `SwarmSnapshot`.
 */
export async function bootstrapSwarmFromCommand(
  text: string,
  options: BootstrapSwarmOptions,
): Promise<SwarmSnapshot> {
  const parsed = parseSwarmCommand(text);
  if (!parsed) {
    throw new Error("Input is not a /swarm command.");
  }
  const problem = swarmCommandProblem(text);
  if (problem === "empty") {
    throw new Error("Provide a goal after /swarm (e.g. /swarm Build feature X).");
  }
  if (problem === "invalid_workers") {
    throw new Error(`Worker count must be an integer between 1 and ${MAX_SWARM_WORKERS}.`);
  }

  const title = deriveSwarmTitle(parsed.goal, parsed.title ?? options.title);
  const resolvedCoordinatorModel = parsed.coordinatorModel ?? options.coordinatorModel;
  const created = await createSwarm({
    title,
    goal: parsed.goal,
    rootDir: options.rootDir,
    ...(resolvedCoordinatorModel ? { coordinatorModel: resolvedCoordinatorModel } : {}),
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.tabId ? { tabId: options.tabId } : {}),
  });

  const briefs = options.workerBriefs ?? [];
  const count = Math.max(parsed.workerCount ?? 0, briefs.length);
  if (count <= 0) {
    return created;
  }

  const model = parsed.model ?? options.defaultModel;
  const workspaceMode = parsed.workspaceMode ?? options.workspaceMode ?? "share";

  for (let i = 0; i < count; i += 1) {
    const workerName = `worker-${i + 1}`;
    const brief =
      briefs[i]?.trim() ||
      `Work on slice ${i + 1} of ${count} for swarm goal: ${parsed.goal}`;
    await addSwarmWorker({
      swarmId: created.swarmId,
      name: workerName,
      role: "Worker",
      model,
      workspaceMode,
      brief,
      machineTarget: parsed.machineTarget,
    });
  }

  return getSwarmSnapshot(created.swarmId);
}
