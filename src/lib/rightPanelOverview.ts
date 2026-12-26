import { extractTurnSteps, type RunningStepItem } from "@/components/chat/RunningStepsBox";
import type { LocalArtifactRecord } from "@/lib/localArtifacts";
import type { SwarmWorker } from "@/lib/swarmBoard";
import { shellCommandInput } from "@/lib/shellCommand";
import { prIdentity } from "@/lib/sessionPrs";
import { backgroundTaskReport, buildTranscript, type ToolCall, type Transcript, type Turn, type WorkItem } from "@/lib/transcript";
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
const SHELL_TOOL_NAMES = new Set(["execute", "run_command", "Bash", "bash", "execute_command", "shell"]);
const ARTIFACT_WRITE_TOOLS = new Set(["write_file", "Write"]);
const TASK_ID_RE = /(?:task id|background with id):\s*([^\s"'`.,;]+)/i;
const OUTPUT_FILE_RE = /(?:Output is being written to|Task logs are available at|Output file|output_file|Log file):\s*(?:"([^"]+)"|'([^']+)'|`([^`]+)`|([^\s\r\n]+))/i;
const OUTPUT_FILE_TAG_RE = /<output-file>([^<]+)<\/output-file>/i;
const NON_ZERO_EXIT_RE = /Command exited with code ([1-9]\d*)/i;

function extractOutputFilePath(result: ToolCall["result"], text: string): string | undefined {
  const structured =
    result?.structured && typeof result.structured === "object"
      ? (result.structured as Record<string, unknown>)
      : null;
  const fromStructured =
    (typeof structured?.outputFile === "string" && structured.outputFile.trim()) ||
    (typeof structured?.output_file === "string" && structured.output_file.trim()) ||
    "";
  if (fromStructured) return fromStructured;
  const tagMatch = text.match(OUTPUT_FILE_TAG_RE);
  if (tagMatch?.[1]?.trim()) return tagMatch[1].trim();
  const match = text.match(OUTPUT_FILE_RE);
  const raw = (match?.[1] || match?.[2] || match?.[3] || match?.[4] || "").trim().replace(/^file:\/\//i, "");
  if (!raw) return undefined;
  return raw.replace(/[.,;)\]]+$/, "") || undefined;
}

function meaningfulTaskOutput(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  // Filter pure launch-status boilerplate lines so we only keep real command output.
  const lines = trimmed.split(/\r?\n/);
  const kept = lines.filter((line) => {
    const l = line.trim();
    if (!l) return true;
    if (/^Tool is running as a background task with task id:/i.test(l)) return false;
    if (/^Task Description:/i.test(l)) return false;
    if (/^Command (?:running in|was moved to the) background with ID:/i.test(l)) return false;
    if (/^Output is being written to:/i.test(l)) return false;
    if (/^Task logs are available at:/i.test(l)) return false;
    if (/^Log output:$/i.test(l)) return false;
    return true;
  });
  const cleaned = kept.join("\n").trim();
  return cleaned || undefined;
}

function normalizeToolName(name: string): string {
  const trimmed = name.trim();
  const idx = trimmed.lastIndexOf("__");
  const base = idx >= 0 ? trimmed.slice(idx + 2) : trimmed;
  return base.replace(/^Run\s+/i, "");
}

function* iterWorkToolCalls(work: readonly WorkItem[]): Iterable<ToolCall> {
  for (const item of work) {
    if (item.kind === "tool") {
      yield item.call;
    } else if (item.kind === "tool_group") {
      for (const call of item.calls) yield call;
    }
  }
}

function hasNonZeroExit(result: ToolCall["result"], resultText: string): boolean {
  if (result?.exitCode != null && result.exitCode !== 0) return true;
  return NON_ZERO_EXIT_RE.test(resultText);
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

const PR_CREATE_TITLE_RE = /(?:^|\s)(?:--title|-t)(?:=|\s+)(?:"([^"]+)"|'([^']+)')/;
const PR_JSON_OBJECT_RE = /\{[^{}]*"url"\s*:\s*"https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+"[^{}]*\}/g;

// gh may print a single PR, an array, or the grouped output of "pr status".
// Parse the whole document before considering individual lines so nested
// fields and pretty-printed rows survive terminal formatting.
function parsePrJson(text: string): Record<string, unknown>[] | null {
  try {
    const value = JSON.parse(text);
    const rows = Array.isArray(value) ? value :
      value?.url ? [value] : [value?.currentBranch, value?.createdBy, value?.needsReview].flat();
    return rows.filter((row) => row && typeof row === "object");
  } catch {
    return null;
  }
}

function* prJsonRows(blob: string): Generator<Record<string, unknown>> {
  if (!blob.includes('"url"')) return;
  // Discard command output labels and trailing diagnostics around the JSON.
  const start = blob.search(/[\[{]/);
  if (start < 0) return;
  const end = Math.max(blob.lastIndexOf("}"), blob.lastIndexOf("]"));
  const document = parsePrJson(blob.slice(start, end + 1));
  if (document) {
    yield* document;
    return;
  }

  // Preserve command order in mixed output. Only scan the text between
  // complete JSON lines for embedded, possibly multi-line flat objects.
  let offset = 0;
  for (const line of blob.matchAll(/^.*"url".*$/gm)) {
    const rows = parsePrJson(line[0]);
    if (!rows?.length) continue;
    yield* embeddedPrRows(blob.slice(offset, line.index));
    yield* rows;
    offset = line.index + line[0].length;
  }
  yield* embeddedPrRows(blob.slice(offset));
}

function* embeddedPrRows(text: string) {
  for (const fragment of text.matchAll(PR_JSON_OBJECT_RE)) {
    yield* (parsePrJson(fragment[0]) ?? []);
  }
}

function extractEventTextBlobs(payload: Record<string, unknown>): string[] {
  const blobs: string[] = [];
  if (typeof payload.text === "string" && payload.text) blobs.push(payload.text);
  if (typeof payload.finalText === "string" && payload.finalText) blobs.push(payload.finalText);
  if (typeof payload.content === "string" && payload.content) blobs.push(payload.content);
  if (Array.isArray(payload.blocks)) {
    for (const block of payload.blocks) {
      if (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string") {
        blobs.push((block as Record<string, unknown>).text as string);
      }
    }
  }
  const result = payload.result as Record<string, unknown> | undefined;
  if (result) {
    if (typeof result.text === "string" && result.text) blobs.push(result.text);
    if (typeof result.output === "string" && result.output) blobs.push(result.output);
    if (typeof result.stdout === "string" && result.stdout) blobs.push(result.stdout);
  }
  return blobs;
}

export function normalizePrState(raw: unknown, isDraft?: boolean): RightPanelPullRequestSummary["state"] {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (s === "merged") return "merged";
  if (s === "closed") return "closed";
  if (isDraft === true || s === "draft") return "draft";
  return s === "open" ? "open" : undefined;
}

function isRepoSlugTitle(title: string | undefined, repo: string): boolean {
  return !title || title.trim().toLowerCase() === repo.trim().toLowerCase();
}

/**
 * Extract Pull Requests from GitHub session associations plus any GitHub PR URLs
 * created or referenced in conversation events (including `turn_completed.finalText`,
 * `tool_call_completed.result.text`, `gh pr create`, and `gh pr list --json`).
 */
export function extractOverviewPullRequests(
  events: readonly AgentEvent[],
  linkedPrs: readonly RightPanelPullRequestSummary[],
): RightPanelPullRequestSummary[] {
  const byKey = new Map<string, RightPanelPullRequestSummary>();
  const upsert = (pr: RightPanelPullRequestSummary, fallbackRepo?: string) => {
    const key = pr.url ? prIdentity(pr.url) : `#${pr.number}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, pr);
      return;
    }
    if (!existing.title || (fallbackRepo && isRepoSlugTitle(existing.title, fallbackRepo))) {
      existing.title = pr.title;
    }
    if (pr.state && existing.state !== "merged") existing.state = pr.state;
    if (pr.source === "created" && existing.source !== "linked") existing.source = "created";
  };

  for (const pr of linkedPrs) upsert({ ...pr, source: "linked" });

  // Track `gh pr create` metadata by callId so its tool result gets the exact PR title & draft flag.
  const prCreateHints = new Map<string, { title?: string; draft: boolean }>();

  for (const event of events) {
    const payload = event.payload as Record<string, unknown> | undefined;
    if (!payload) continue;

    if (payload.type === "tool_call_started" && typeof payload.callId === "string") {
      const cmd = shellCommandInput(payload.input);
      if (/\bgh\s+pr\s+create\b/i.test(cmd)) {
        const titleMatch = cmd.match(PR_CREATE_TITLE_RE);
        const title = (titleMatch?.[1] ?? titleMatch?.[2])?.trim();
        const draft = /(?:^|\s)(?:--draft|-d)(?:\s|$)/.test(cmd);
        prCreateHints.set(payload.callId, { title, draft });
      }
    }

    const callHint =
      payload.type === "tool_call_completed" && typeof payload.callId === "string"
        ? prCreateHints.get(payload.callId)
        : undefined;

    const blobs = extractEventTextBlobs(payload);
    for (const blob of blobs) {
      if (!blob.includes("/pull/")) continue;
      for (const row of prJsonRows(blob)) {
        if (typeof row.url !== "string") continue;
        const parts = row.url.matchAll(PR_URL_RE).next().value;
        if (!parts) continue;
        const [url, repo, number] = parts;
        upsert({
          number: Number(number),
          title: typeof row.title === "string" && row.title.trim() ? row.title.trim() : repo,
          url,
          state: normalizePrState(row.state, row.isDraft === true),
          source: "mentioned",
        }, repo);
      }

      for (const match of blob.matchAll(PR_URL_RE)) {
        const repo = match[1];
        const number = Number(match[2]);
        const url = match[0];
        if (!Number.isFinite(number)) continue;
        const before = blob.slice(Math.max(0, match.index - 80), match.index);
        const action = new RegExp(`\\b(merged|closed)\\s+\\[?(?:PR\\s+)?#${number}\\]?\\s*\\($`, "i").exec(before)?.[1].toLowerCase();
        const mergedHint = action === "merged" || new RegExp(`#${number}\\b[^#\\n]{0,80}\\bmerged\\b`, "i").test(blob);
        const closedHint = action === "closed" || new RegExp(`#${number}\\b[^#\\n]{0,80}\\bclosed\\b`, "i").test(blob);
        const draftHint =
          !mergedHint &&
          !closedHint &&
          (callHint?.draft === true ||
            /Creating draft pull request/i.test(blob) ||
            new RegExp(`(?:draft\\s+pr\\s+#?${number}|#${number}[^\\n]{0,80}\\bdraft\\b|Status:\\s*Draft)`, "i").test(blob));
        const inlineTitleMatch = new RegExp(`#${number}\\s*[—–:-]\\s*\`?([^\\n\`*]+)`, "i").exec(blob);
        const title = callHint?.title || inlineTitleMatch?.[1]?.trim() || repo;
        upsert(
          {
            number,
            title,
            url,
            state: mergedHint ? "merged" : closedHint ? "closed" : draftHint ? "draft" : undefined,
            source: callHint ? "created" : "mentioned",
          },
          repo,
        );
      }
    }
  }

  return [...byKey.values()].sort((a, b) => Number(a.source === "mentioned") - Number(b.source === "mentioned"));
}

/**
 * Extract Subagents from active swarm workers, opened subagent tabs, and any
 * subagent/task tool invocations recorded in conversation events.
 */
export function extractOverviewSubagents(
  events: readonly AgentEvent[],
  swarmWorkers: readonly SwarmWorker[],
  precomputedTranscript?: Transcript,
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
    const transcript = precomputedTranscript ?? buildTranscript(events as AgentEvent[], false);
    for (const turn of transcript.turns) {
      for (const call of iterWorkToolCalls(turn.work)) {
        const tool = normalizeToolName(call.name);
        if (!SUBAGENT_TOOL_NAMES.has(tool)) continue;
        const input = (call.input && typeof call.input === "object"
          ? call.input
          : {}) as Record<string, unknown>;
        const role =
          (typeof input.Role === "string" && input.Role.trim()) ||
          (typeof input.description === "string" && input.description.trim()) ||
          (typeof input.subagent_type === "string" && input.subagent_type.trim()) ||
          (typeof input.TypeName === "string" && input.TypeName.trim()) ||
          "Subagent";
        const id = `call:${call.callId}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const isRunning = !call.result && !call.abandoned;
        const state: RightPanelSubagentSummary["state"] = isRunning
          ? "working"
          : call.result?.isError
            ? "blocked"
            : "done";
        list.push({ id, name: role, state });
      }
    }
  }

  return list;
}

function formatScheduleLabel(input: Record<string, unknown>, cronExpr: string | null, durationSecs: number | null): string {
  const prompt =
    (typeof input.Prompt === "string" && input.Prompt.trim()) ||
    (typeof input.prompt === "string" && input.prompt.trim()) ||
    "";
  let base = "Scheduled watcher";
  if (prompt) {
    const firstLine = prompt.split("\n")[0].trim();
    const colonIdx = firstLine.indexOf(":");
    if (colonIdx > 2 && colonIdx <= 44) {
      base = firstLine.slice(0, colonIdx).trim();
    } else {
      const sentence = firstLine.split(/[.!?](?:\s|$)/)[0].trim();
      base = sentence.length > 56 ? `${sentence.slice(0, 55).trimEnd()}…` : sentence;
    }
  }
  if (cronExpr) return `${base} (${cronExpr})`;
  if (durationSecs != null && durationSecs > 0) return `${base} (${durationSecs}s)`;
  return base;
}

/**
 * Extract Background Tasks from a built Transcript + live terminal panes:
 * covers terminal shells, daemon/background shell commands (`execute`,
 * `run_command`, `Bash`), and scheduled/cron watchers (`schedule`, `Run schedule`,
 * `CronCreate`), respecting later `manage_task(kill)` / `CronDelete` calls.
 */
interface TaskWork {
  cancelled: Extract<WorkItem, { kind: "background_task_cancelled" }>[];
  /** Calls that stop a task or read its output. */
  about: ToolCall[];
  /** Calls that start one: a schedule, or a shell command left running. */
  starts: ToolCall[];
}

const inputOf = (call: ToolCall) => (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;

const structuredTaskId = (call: ToolCall): string | null => {
  const s = call.result?.structured && typeof call.result.structured === "object" ? (call.result.structured as Record<string, unknown>) : null;
  return (typeof s?.backgroundTaskId === "string" && s.backgroundTaskId.trim()) || (typeof s?.taskId === "string" && s.taskId.trim()) || null;
};

const cronOf = (input: Record<string, unknown>) =>
  (typeof input.CronExpression === "string" && input.CronExpression.trim()) ||
  (typeof input.cronExpression === "string" && input.cronExpression.trim()) ||
  (typeof input.cron === "string" && input.cron.trim()) ||
  null;

const durationOf = (input: Record<string, unknown>) =>
  typeof input.DurationSeconds === "number" ? input.DurationSeconds : typeof input.durationSeconds === "number" ? input.durationSeconds : null;

const isDaemonCall = (input: Record<string, unknown>) => input.IsDaemon === true || input.isDaemon === true;

const schedules = (toolLower: string, input: Record<string, unknown>) =>
  toolLower === "schedule" || toolLower === "croncreate" || Boolean(cronOf(input)) || durationOf(input) != null;

/** A call's tool is about a background task by its name alone. */
const ABOUT_TASKS = new Set(["taskstop", "killshell", "killbash", "crondelete", "delete_schedule", "bashoutput", "taskoutput"]);

/**
 * The few calls of a turn that have to do with background tasks. A long chat
 * has thousands that do not, and this is asked again with every step of a
 * running turn. A turn that changed is another object (`TranscriptReducer`),
 * so what was found in one holds for as long as it is shown.
 */
const taskWork = new WeakMap<Turn, TaskWork>();

function taskWorkOf(turn: Turn): TaskWork {
  const known = taskWork.get(turn);
  if (known) return known;
  const found: TaskWork = { cancelled: [], about: [], starts: [] };
  for (const item of turn.work) if (item.kind === "background_task_cancelled") found.cancelled.push(item);
  for (const call of iterWorkToolCalls(turn.work)) {
    const tool = normalizeToolName(call.name);
    const toolLower = tool.toLowerCase();
    if (ABOUT_TASKS.has(toolLower) || toolLower.includes("manage_task")) found.about.push(call);
    const input = inputOf(call);
    if (schedules(toolLower, input)) {
      found.starts.push(call);
    } else if (SHELL_TOOL_NAMES.has(tool) || SHELL_TOOL_NAMES.has(toolLower)) {
      if (isDaemonCall(input) || input.run_in_background === true || input.background === true || structuredTaskId(call) || backgroundTaskReport(call)) found.starts.push(call);
    }
  }
  taskWork.set(turn, found);
  return found;
}

export function extractBackgroundTasksFromTranscript(
  transcript: Pick<Transcript, "turns"> & { tasks?: Transcript["tasks"] },
  terminalTasks: readonly RightPanelBackgroundTask[],
): RightPanelBackgroundTask[] {
  const list: RightPanelBackgroundTask[] = [];
  const seen = new Set<string>();
  const killedTaskIds = new Set<string>();
  const polledOutputs = new Map<string, string>();
  const shellMeta = new Map<string, { labelKey: string; commandKey: string | null; fromTranscript: boolean }>();
  const liveTranscriptTaskLabels = new Set<string>();

  // First pass: collect task/job IDs explicitly stopped via manage_task(kill), TaskStop, KillShell, CronDelete,
  // or a persisted UI `background_task_cancelled` event, and collect latest polled outputs.
  for (const turn of transcript.turns) {
    const work = taskWorkOf(turn);
    for (const item of work.cancelled) {
      const rawId = item.taskId.trim();
      if (rawId) {
        const strippedId = rawId.startsWith("cmd:") ? rawId.slice(4) : rawId;
        killedTaskIds.add(rawId);
        killedTaskIds.add(strippedId);
        if (item.output?.trim()) {
          const trimmed = item.output.trim();
          polledOutputs.set(rawId, trimmed);
          polledOutputs.set(strippedId, trimmed);
        }
      }
    }
    for (const call of work.about) {
      const toolLower = normalizeToolName(call.name).toLowerCase();
      const input = inputOf(call);
      if (toolLower.includes("manage_task")) {
        const action = String(input.Action ?? input.action ?? "").toLowerCase();
        const taskId = String(input.TaskId ?? input.taskId ?? "").trim();
        if (action === "kill" && taskId) killedTaskIds.add(taskId);
        if (action === "status" && taskId && call.result?.text) {
          const text = call.result.text.trim();
          if (text) polledOutputs.set(taskId, text);
        }
      } else if (toolLower === "taskstop" || toolLower === "killshell" || toolLower === "killbash") {
        const taskId = String(input.task_id ?? input.shell_id ?? input.id ?? "").trim();
        if (taskId) killedTaskIds.add(taskId);
      } else if (toolLower === "crondelete" || toolLower === "delete_schedule") {
        const id = String(input.id ?? input.jobId ?? input.TaskId ?? "").trim();
        if (id) killedTaskIds.add(id);
      } else if (toolLower === "bashoutput" || toolLower === "taskoutput") {
        const taskId = String(input.task_id ?? input.bash_id ?? input.shell_id ?? input.id ?? "").trim();
        if (taskId && call.result?.text) {
          const prev = polledOutputs.get(taskId);
          const next = call.result.text.trim();
          if (next) polledOutputs.set(taskId, prev ? `${prev}\n${next}` : next);
        }
      }
    }
  }

  for (const t of terminalTasks) {
    if (!t.id || seen.has(t.id) || killedTaskIds.has(t.id)) continue;
    seen.add(t.id);
    list.push({
      ...t,
      kind: t.kind ?? "shell",
    });
  }

  if (Array.isArray(transcript.tasks)) {
    for (const task of transcript.tasks) {
      if (!task.id || seen.has(task.id) || killedTaskIds.has(task.id) || killedTaskIds.has(`cmd:${task.id}`)) continue;
      seen.add(task.id);
      const label = task.label?.trim() || task.kind?.trim() || task.id;
      const kind =
        task.kind?.toLowerCase().includes("schedule") || task.kind?.toLowerCase().includes("cron")
          ? "schedule"
          : "shell";
      const entry: RightPanelBackgroundTask = {
        id: task.id,
        label,
        status: "running",
        kind,
      };
      if (task.command?.trim()) entry.command = task.command.trim();
      if (task.outputFile?.trim()) entry.outputFile = task.outputFile.trim();
      list.push(entry);
      if (kind === "shell") {
        liveTranscriptTaskLabels.add(label.toLowerCase());
      }
    }
  }

  const supersedeFailedShellAttempts = (labelKey: string, commandKey: string | null) => {
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = list[i];
      if (entry.kind !== "shell" || entry.status !== "error") continue;
      const meta = shellMeta.get(entry.id);
      if (!meta?.fromTranscript) continue;
      if (meta.labelKey === labelKey || (commandKey !== null && meta.commandKey === commandKey)) {
        list.splice(i, 1);
        shellMeta.delete(entry.id);
      }
    }
  };

  for (const turn of transcript.turns) {
    for (const call of taskWorkOf(turn).starts) {
      const toolLower = normalizeToolName(call.name).toLowerCase();
      const input = inputOf(call);
      const resultText = call.result?.text ?? "";
      const taskIdMatch = resultText.match(TASK_ID_RE);
      const matchedTaskId = taskIdMatch?.[1]?.trim() ?? null;
      const isKilled = Boolean(matchedTaskId && killedTaskIds.has(matchedTaskId));
      const isDaemon = isDaemonCall(input);
      const isRunningCall = !call.result && !call.abandoned;
      const isFailed = Boolean(call.result?.isError || hasNonZeroExit(call.result, resultText));
      const cronExpr = cronOf(input);
      const durationSecs = durationOf(input);

      if (schedules(toolLower, input)) {
        const id = matchedTaskId ?? `sched:${call.callId}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const scheduleKilled = isKilled || killedTaskIds.has(id) || killedTaskIds.has(call.callId);
        const status: RightPanelBackgroundTask["status"] = isFailed
          ? "error"
          : scheduleKilled
            ? "done"
            : isDaemon || Boolean(cronExpr) || isRunningCall
              ? "running"
              : "done";
        list.push({
          id,
          label: formatScheduleLabel(input, cronExpr, durationSecs),
          status,
          kind: "schedule",
        });
        continue;
      }

      const structuredBgId = structuredTaskId(call);
      const report = backgroundTaskReport(call);
      const spawnedBg = Boolean(report || structuredBgId);

      const id = structuredBgId ?? matchedTaskId ?? `cmd:${call.callId}`;
      const commandRaw =
        (typeof input.CommandLine === "string" && input.CommandLine.trim()) ||
        (typeof input.command === "string" && input.command.trim()) ||
        "";
      const cwdRaw =
        (typeof input.cwd === "string" && input.cwd.trim()) ||
        (typeof input.Cwd === "string" && input.Cwd.trim()) ||
        (typeof input.workdir === "string" && input.workdir.trim()) ||
        undefined;
      const outputFile = extractOutputFilePath(call.result, resultText);
      const outputText = polledOutputs.get(id) ?? meaningfulTaskOutput(resultText);
      const label =
        (typeof input.toolSummary === "string" && input.toolSummary.trim()) ||
        (typeof input.description === "string" && input.description.trim()) ||
        commandRaw ||
        report?.label ||
        "Background command";
      const labelKey = label.toLowerCase();
      const commandKey = commandRaw ? commandRaw.toLowerCase() : null;
      const taskKilled = isKilled || killedTaskIds.has(id) || killedTaskIds.has(call.callId);
      const status: RightPanelBackgroundTask["status"] = isFailed
        ? "error"
        : taskKilled
          ? "done"
          : isDaemon || spawnedBg || isRunningCall
            ? "running"
            : "done";

      const existing =
        list.find((entry) => entry.id === id) ??
        list.find((entry) => entry.id === call.callId);
      if (existing) {
        if (!existing.command && commandRaw) existing.command = commandRaw;
        if (!existing.outputFile && outputFile) existing.outputFile = outputFile;
        if (!existing.output && outputText) existing.output = outputText;
        if (!existing.cwd && cwdRaw) existing.cwd = cwdRaw;
        if (existing.status === "running" || status === "running") {
          supersedeFailedShellAttempts(labelKey, commandKey);
        }
        continue;
      }
      seen.add(id);
      if (status === "running") {
        supersedeFailedShellAttempts(labelKey, commandKey);
      }
      const taskEntry: RightPanelBackgroundTask = { id, label, status, kind: "shell" };
      if (commandRaw) taskEntry.command = commandRaw;
      if (outputFile) taskEntry.outputFile = outputFile;
      if (outputText) taskEntry.output = outputText;
      if (cwdRaw) taskEntry.cwd = cwdRaw;
      list.push(taskEntry);
      shellMeta.set(id, { labelKey, commandKey, fromTranscript: true });
    }
  }

  for (const entry of list) {
    if (!entry.output && polledOutputs.has(entry.id)) {
      entry.output = polledOutputs.get(entry.id);
    }
  }

  for (const labelKey of liveTranscriptTaskLabels) {
    supersedeFailedShellAttempts(labelKey, null);
  }

  // Running tasks first, preserving recency within each status group.
  return list.sort((a, b) => {
    const rank = (s: RightPanelBackgroundTask["status"]) => (s === "running" ? 0 : s === "error" ? 1 : 2);
    return rank(a.status) - rank(b.status);
  });
}

/**
 * Extract Background Tasks from live terminal panes plus background/daemon shell
 * commands and scheduled watchers recorded in conversation events.
 */
export function extractOverviewBackgroundTasks(
  events: readonly AgentEvent[],
  terminalTasks: readonly RightPanelBackgroundTask[],
  precomputedTranscript?: Transcript,
): RightPanelBackgroundTask[] {
  if (events.length === 0) {
    return terminalTasks.map((t) => ({ ...t, kind: t.kind ?? "shell" }));
  }
  const transcript = precomputedTranscript ?? buildTranscript(events as AgentEvent[], false);
  return extractBackgroundTasksFromTranscript(transcript, terminalTasks);
}

/**
 * Extract Goals from `/goal` prompts and the latest live checklist/plan steps
 * using the same snapshots and task updates as the chat card.
 */
export function extractOverviewGoals(
  events: readonly AgentEvent[],
  precomputedTranscript?: Transcript,
): RightPanelGoalSummary[] {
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

  const transcript = precomputedTranscript ?? buildTranscript(events as AgentEvent[], false);
  let latestSteps: RunningStepItem[] | undefined;
  for (const turn of transcript.turns) {
    latestSteps = extractTurnSteps(turn.work)?.items ?? latestSteps;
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
  localArtifacts: readonly LocalArtifactRecord[] = [],
  precomputedTranscript?: Transcript,
): RightPanelArtifactSummary[] {
  const list: RightPanelArtifactSummary[] = [];
  const seen = new Set<string>();

  for (const record of Array.isArray(localArtifacts) ? localArtifacts : []) {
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
    const transcript = precomputedTranscript ?? buildTranscript(events as AgentEvent[], false);
    for (const turn of transcript.turns) {
      for (const call of iterWorkToolCalls(turn.work)) {
        const tool = normalizeToolName(call.name);
        if (!ARTIFACT_WRITE_TOOLS.has(tool)) continue;
        const input = (call.input && typeof call.input === "object"
          ? call.input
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
