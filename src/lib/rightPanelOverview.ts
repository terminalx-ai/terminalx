import { extractStepsFromToolCall } from "@/components/chat/RunningStepsBox";
import type { LocalArtifactRecord } from "@/lib/localArtifacts";
import type { SwarmWorker } from "@/lib/swarmBoard";
import { buildTranscript } from "@/lib/transcript";
import type { AgentEvent } from "@/types/events";
import type {
  RightPanelArtifactSummary,
  RightPanelBackgroundTask,
  RightPanelGoalSummary,
  RightPanelPullRequestSummary,
  RightPanelSubagentSummary,
  RightPanelUploadSummary,
} from "@/components/layout/RightPanelNewTabHub";

const PR_URL_RE = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/g;
const SUBAGENT_TOOL_NAMES = new Set(["invoke_subagent", "Agent", "Task", "spawn_agent"]);
const SHELL_TOOL_NAMES = new Set(["run_command", "Bash", "bash", "execute_command", "shell"]);
const ARTIFACT_WRITE_TOOLS = new Set(["write_file", "Write"]);

function normalizeToolName(name: string): string {
  const trimmed = name.trim();
  const idx = trimmed.lastIndexOf("__");
  return idx >= 0 ? trimmed.slice(idx + 2) : trimmed;
}

/** Turn a filename or slug (`media_1796741545827_e3513cbd.png` or `ui-audit.md`) into a readable title. */
export function humanizeLabel(raw: string): string {
  const leaf = raw.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? raw;
  const stem = leaf.replace(/\.[a-z0-9]{1,6}$/i, "");
  const cleaned = stem.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return leaf || raw;
  return cleaned
    .split(" ")
    .map((word) => (word.length > 0 ? word[0].toUpperCase() + word.slice(1) : word))
    .join(" ");
}

/**
 * Extract Pull Requests from GitHub session associations plus any GitHub PR URLs
 * created or referenced in conversation events.
 */
export function extractOverviewPullRequests(
  events: readonly AgentEvent[],
  linkedPrs: readonly RightPanelPullRequestSummary[],
): RightPanelPullRequestSummary[] {
  const byKey = new Map<string, RightPanelPullRequestSummary>();
  for (const pr of linkedPrs) {
    const key = pr.url ? pr.url.toLowerCase() : `#${pr.number}`;
    byKey.set(key, pr);
  }

  for (const event of events) {
    const payload = event.payload as Record<string, unknown> | undefined;
    if (!payload) continue;
    const blobs: string[] = [];
    if (typeof payload.text === "string") blobs.push(payload.text);
    const result = payload.result as Record<string, unknown> | undefined;
    if (result && typeof result.output === "string") blobs.push(result.output);
    if (result && typeof result.stdout === "string") blobs.push(result.stdout);

    for (const blob of blobs) {
      PR_URL_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = PR_URL_RE.exec(blob)) !== null) {
        const repo = match[1];
        const number = Number(match[2]);
        const url = match[0];
        if (!Number.isFinite(number)) continue;
        const key = url.toLowerCase();
        if (byKey.has(key) || byKey.has(`#${number}`)) continue;
        const mergedHint = new RegExp(`#${number}\\b[^\\n]{0,60}\\bmerged\\b`, "i").test(blob);
        byKey.set(key, {
          number,
          title: repo,
          url,
          state: mergedHint ? "merged" : "open",
        });
      }
    }
  }

  return [...byKey.values()];
}

/**
 * Extract Subagents from active swarm workers, opened subagent tabs, and any
 * subagent/task tool invocations recorded in conversation events.
 */
export function extractOverviewSubagents(
  events: readonly AgentEvent[],
  swarmWorkers: readonly SwarmWorker[],
): RightPanelSubagentSummary[] {
  const list: RightPanelSubagentSummary[] = [];
  const seen = new Set<string>();

  for (const worker of swarmWorkers) {
    const key = `swarm:${worker.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({
      id: worker.id || key,
      name: worker.name,
      role: worker.role,
      state: worker.state,
      worker,
    });
  }

  if (events.length > 0) {
    const transcript = buildTranscript(events as AgentEvent[], false);
    for (const turn of transcript.turns) {
      for (const item of turn.work) {
        if (item.kind !== "tool") continue;
        const tool = normalizeToolName(item.call.name);
        if (!SUBAGENT_TOOL_NAMES.has(tool)) continue;
        const input = (item.call.input && typeof item.call.input === "object"
          ? item.call.input
          : {}) as Record<string, unknown>;
        const role =
          (typeof input.Role === "string" && input.Role.trim()) ||
          (typeof input.description === "string" && input.description.trim()) ||
          (typeof input.subagent_type === "string" && input.subagent_type.trim()) ||
          (typeof input.TypeName === "string" && input.TypeName.trim()) ||
          "Subagent";
        const id = `call:${item.call.callId}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const isRunning = !item.call.result && !item.call.abandoned;
        const state: RightPanelSubagentSummary["state"] = isRunning
          ? "working"
          : item.call.result?.isError
            ? "blocked"
            : "done";
        list.push({ id, name: role, state });
      }
    }
  }

  return list;
}

/**
 * Extract Background Tasks from live terminal panes plus background/daemon shell
 * commands recorded in conversation events.
 */
export function extractOverviewBackgroundTasks(
  events: readonly AgentEvent[],
  terminalTasks: readonly RightPanelBackgroundTask[],
): RightPanelBackgroundTask[] {
  const list: RightPanelBackgroundTask[] = [...terminalTasks];
  const seen = new Set(terminalTasks.map((t) => t.id));

  if (events.length > 0) {
    const transcript = buildTranscript(events as AgentEvent[], false);
    for (const turn of transcript.turns) {
      for (const item of turn.work) {
        if (item.kind !== "tool") continue;
        const tool = normalizeToolName(item.call.name);
        if (!SHELL_TOOL_NAMES.has(tool)) continue;
        const input = (item.call.input && typeof item.call.input === "object"
          ? item.call.input
          : {}) as Record<string, unknown>;
        const isRunning = !item.call.result && !item.call.abandoned;
        const isBg =
          input.IsDaemon === true ||
          input.run_in_background === true ||
          input.background === true ||
          (isRunning && typeof input.CommandLine === "string");
        if (!isBg) continue;
        const id = `cmd:${item.call.callId}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const label =
          (typeof input.toolSummary === "string" && input.toolSummary.trim()) ||
          (typeof input.description === "string" && input.description.trim()) ||
          (typeof input.CommandLine === "string" && input.CommandLine.trim()) ||
          (typeof input.command === "string" && input.command.trim()) ||
          "Background command";
        const status: RightPanelBackgroundTask["status"] = isRunning
          ? "running"
          : item.call.result?.isError
            ? "error"
            : "done";
        list.push({ id, label, status });
      }
    }
  }

  return list;
}

/**
 * Extract Goals from `/goal` prompts and the latest live checklist/plan steps
 * (`update_steps`, `TodoWrite`, `update_plan`, or ACP `plan`).
 */
export function extractOverviewGoals(events: readonly AgentEvent[]): RightPanelGoalSummary[] {
  if (events.length === 0) return [];
  const goals: RightPanelGoalSummary[] = [];
  const seenTitles = new Set<string>();

  for (const event of events) {
    if (event.payload.type === "goal_updated") {
      const objective = event.payload.goal.objective.trim();
      if (objective && !seenTitles.has(objective.toLowerCase())) {
        seenTitles.add(objective.toLowerCase());
        const status: RightPanelGoalSummary["status"] =
          event.payload.goal.status === "complete"
            ? "done"
            : event.payload.goal.status === "blocked" ||
                event.payload.goal.status === "budgetLimited" ||
                event.payload.goal.status === "usageLimited"
              ? "failed"
              : event.payload.goal.status === "paused"
                ? "pending"
                : "in_progress";
        goals.push({ id: `goal:${event.id}`, title: objective, status });
      }
      continue;
    }
    if (event.payload.type !== "user_message" || typeof event.payload.text !== "string") continue;
    const match = event.payload.text.trim().match(/^\/goal\s+(.+)/i);
    if (!match) continue;
    const title = match[1].trim().split("\n")[0].slice(0, 120);
    if (!title || seenTitles.has(title.toLowerCase())) continue;
    seenTitles.add(title.toLowerCase());
    goals.push({ id: `goal-msg:${event.id}`, title, status: "in_progress" });
  }

  const transcript = buildTranscript(events as AgentEvent[], false);
  let latestSteps: ReturnType<typeof extractStepsFromToolCall> = null;
  for (const turn of transcript.turns) {
    for (const item of turn.work) {
      if (item.kind !== "tool") continue;
      const steps = extractStepsFromToolCall(item.call);
      if (steps && steps.length > 0) latestSteps = steps;
    }
  }

  if (latestSteps) {
    for (let i = 0; i < latestSteps.length; i++) {
      const step = latestSteps[i];
      if (seenTitles.has(step.title.toLowerCase())) continue;
      seenTitles.add(step.title.toLowerCase());
      goals.push({
        id: `step:${i}:${step.title}`,
        title: step.title,
        status: step.status,
      });
    }
  }

  return goals;
}

/**
 * Extract Artifacts from local session artifacts (`useLocalArtifacts`) plus any
 * artifact files created via `write_file` with `ArtifactMetadata`.
 */
export function extractOverviewArtifacts(
  events: readonly AgentEvent[],
  localArtifacts: readonly LocalArtifactRecord[],
): RightPanelArtifactSummary[] {
  const list: RightPanelArtifactSummary[] = [];
  const seen = new Set<string>();

  for (const record of localArtifacts) {
    const key = `local:${record.slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({
      id: key,
      title: record.title || humanizeLabel(record.slug),
      kind: record.kind,
      slug: record.slug,
      version: record.latestVersion,
    });
  }

  if (events.length > 0) {
    const transcript = buildTranscript(events as AgentEvent[], false);
    for (const turn of transcript.turns) {
      for (const item of turn.work) {
        if (item.kind !== "tool") continue;
        const tool = normalizeToolName(item.call.name);
        if (!ARTIFACT_WRITE_TOOLS.has(tool)) continue;
        const input = (item.call.input && typeof item.call.input === "object"
          ? item.call.input
          : {}) as Record<string, unknown>;
        const path =
          (typeof input.Path === "string" && input.Path.trim()) ||
          (typeof input.file_path === "string" && input.file_path.trim()) ||
          "";
        const hasArtifactMeta = Boolean(input.ArtifactMetadata);
        if (!path || (!hasArtifactMeta && !/\/artifacts?\//i.test(path))) continue;
        const key = `file:${path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const lower = path.toLowerCase();
        const kind: RightPanelArtifactSummary["kind"] = lower.endsWith(".html")
          ? "html"
          : lower.endsWith(".pdf")
            ? "pdf"
            : /\.(png|jpe?g|gif|webp|svg)$/i.test(lower)
              ? "image"
              : "markdown";
        list.push({
          id: key,
          title: humanizeLabel(path),
          kind,
          path,
        });
      }
    }
  }

  return list;
}

/**
 * Extract user Uploads (attached images and files) from `user_message` events,
 * newest first.
 */
export function extractOverviewUploads(events: readonly AgentEvent[]): RightPanelUploadSummary[] {
  if (events.length === 0) return [];
  const list: RightPanelUploadSummary[] = [];
  const seen = new Set<string>();

  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    const payload = event.payload as Record<string, unknown> | undefined;
    if (payload?.type !== "user_message") continue;

    if (Array.isArray(payload.images)) {
      for (let j = payload.images.length - 1; j >= 0; j--) {
        const img = payload.images[j] as { url?: string; path?: string; name?: string } | undefined;
        if (!img) continue;
        const rawRef = img.name || img.path || img.url || "";
        if (!rawRef) continue;
        const key = `img:${img.path || img.url || rawRef}`;
        if (seen.has(key)) continue;
        seen.add(key);
        list.push({
          id: key,
          label: humanizeLabel(rawRef),
          rawName: rawRef,
          kind: "image",
          path: img.path || img.url,
        });
      }
    }

    if (Array.isArray(payload.files)) {
      for (let j = payload.files.length - 1; j >= 0; j--) {
        const file = payload.files[j] as { path?: string; name?: string; mediaType?: string } | undefined;
        if (!file) continue;
        const rawRef = file.name || file.path || "";
        if (!rawRef) continue;
        const key = `file:${file.path || rawRef}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const isImage = Boolean(
          file.mediaType?.startsWith("image/") || /\.(png|jpe?g|gif|webp|svg)$/i.test(rawRef),
        );
        list.push({
          id: key,
          label: humanizeLabel(rawRef),
          rawName: rawRef,
          kind: isImage ? "image" : "file",
          path: file.path,
        });
      }
    }
  }

  return list;
}
