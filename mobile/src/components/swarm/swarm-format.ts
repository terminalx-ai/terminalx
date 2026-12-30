import type {
  RunPiece,
  RunState,
  SanitizedRun,
  SanitizedSwarmMember,
  SanitizedSwarmOverview,
  SwarmBoardMessage,
  SwarmMemberState,
  SwarmOverviewTask,
  SwarmPlanTask,
} from "@mobile/data/host-api";
import { paletteTint } from "@mobile/ui/lifecycle/tint";
import type { Palette } from "@mobile/ui/theme";

export type SwarmTone = "accent" | "info" | "success" | "warning" | "danger" | "muted";

export interface ToneStyle {
  fg: string;
  bg: string;
  border: string;
}

export function toneColors(palette: Palette, tone: SwarmTone): ToneStyle {
  const fg =
    tone === "accent"
      ? palette.accent
      : tone === "info"
        ? palette.info
        : tone === "success"
          ? palette.success
          : tone === "warning"
            ? palette.warning
            : tone === "danger"
              ? palette.danger
              : palette.muted;
  const bg =
    tone === "danger"
      ? paletteTint(fg, "24") ?? palette.raised
      : tone === "muted" || tone === "accent"
        ? palette.raised
        : "transparent";
  const border =
    tone === "muted" || tone === "accent"
      ? palette.border
      : paletteTint(fg, "55") ?? palette.border;
  return { fg, bg, border };
}

export function memberStateMeta(state: SwarmMemberState): { label: string; tone: SwarmTone } {
  switch (state) {
    case "working":
      return { label: "working", tone: "info" };
    case "waiting":
      return { label: "standing by", tone: "muted" };
    case "blocked":
      return { label: "blocked", tone: "warning" };
    case "done":
      return { label: "done", tone: "success" };
    case "killed":
      return { label: "killed", tone: "danger" };
    case "stopped":
    default:
      return { label: "stopped", tone: "muted" };
  }
}

export type PieceDisplayKey =
  | "queued"
  | "active"
  | "blocked"
  | "needs_you"
  | "review"
  | "done"
  | "failed";

export function pieceDisplayMeta(
  piece: RunPiece,
  blockedByDeps: readonly string[] = [],
): { key: PieceDisplayKey; label: string; tone: SwarmTone } {
  switch (piece.state) {
    case "done":
    case "skipped":
      return {
        key: "done",
        label: piece.state === "skipped" ? "skipped" : "done",
        tone: "success",
      };
    case "failed":
    case "stopped":
      return {
        key: "failed",
        label: piece.state === "stopped" ? "stopped" : "failed",
        tone: "danger",
      };
    case "verifying":
      return { key: "review", label: "review", tone: "accent" };
    case "running":
    case "lead":
      return {
        key: "active",
        label: piece.state === "lead" ? "Main agent" : "active",
        tone: "info",
      };
    case "stalled":
      return { key: "needs_you", label: "Needs you", tone: "warning" };
    case "blocked": {
      const hasHumanGate = Boolean(
        (piece.outside && piece.outside.length > 0) || piece.note || piece.toLead || piece.held,
      );
      if (hasHumanGate || blockedByDeps.length === 0) {
        return { key: "needs_you", label: "Needs you", tone: "warning" };
      }
      return { key: "blocked", label: "blocked", tone: "muted" };
    }
    case "queued":
    default:
      if (blockedByDeps.length > 0) {
        return { key: "blocked", label: "blocked", tone: "muted" };
      }
      return { key: "queued", label: "queued", tone: "muted" };
  }
}

export function runStateMeta(state: RunState): { label: string; shortLabel: string; tone: SwarmTone } {
  switch (state) {
    case "awaitingApproval":
      return { label: "Awaiting plan approval", shortLabel: "Approve plan", tone: "warning" };
    case "needsYou":
      return { label: "Needs your input", shortLabel: "Needs you", tone: "warning" };
    case "running":
      return { label: "Running", shortLabel: "Running", tone: "info" };
    case "verifying":
      return { label: "Verifying pieces", shortLabel: "Review", tone: "accent" };
    case "merging":
      return { label: "Merging pieces", shortLabel: "Merging", tone: "accent" };
    case "planned":
      return { label: "Planned", shortLabel: "Planned", tone: "info" };
    case "done":
      return { label: "Completed", shortLabel: "Done", tone: "success" };
    case "failed":
      return { label: "Failed", shortLabel: "Failed", tone: "danger" };
    case "stopped":
    default:
      return { label: "Stopped", shortLabel: "Stopped", tone: "muted" };
  }
}

export function shortRunLabel(runId: string): string {
  const digits = runId.match(/(\d+)$/);
  if (digits) return `Run #${digits[1]}`;
  if (runId.length <= 10) return `Run ${runId}`;
  return `Run ${runId.slice(0, 8)}`;
}

export function initialsOf(name: string): string {
  const clean = name.trim().replace(/^@+/, "");
  if (!clean) return "??";
  const parts = clean.split(/[-_.\s]+/).filter(Boolean);
  if (parts.length >= 2) {
    // Skip short numeric/prefix tokens like "p3" when there are >=3 parts (e.g., "p3-phone-rpc" -> "PR").
    const meaningful = parts.length >= 3 && /^[a-z]\d+$/i.test(parts[0]!) ? parts.slice(1) : parts;
    return `${meaningful[0]![0] ?? ""}${meaningful[1]?.[0] ?? meaningful[0]![1] ?? ""}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

export function shortModelName(model?: string | null): string {
  const raw = (model ?? "").trim();
  if (!raw) return "Default model";
  const lower = raw.toLowerCase();
  if (lower.includes("opus-4-6") || lower.includes("opus-4.6")) return "Opus 4.6";
  if (lower.includes("sonnet-4-6") || lower.includes("sonnet-4.6")) return "Sonnet 4.6";
  if (lower.includes("haiku-4-5") || lower.includes("haiku-4.5")) return "Haiku 4.5";
  if (lower.includes("gpt-5.4") || lower.includes("gpt-5-4")) return "GPT-5.4";
  if (lower.includes("gpt-5")) return "GPT-5";
  if (lower.includes("gemini-4-neon")) return "Gemini 4 Neon";
  if (lower.includes("gemini-2.5-pro")) return "Gemini 2.5 Pro";
  if (lower.includes("o3")) return "o3";
  return raw;
}

export function formatRelativeTime(iso?: string | null, nowMs = Date.now()): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return `${days}d ago`;
}

export function formatElapsed(createdAt?: string | null, nowMs = Date.now()): string {
  if (!createdAt) return "";
  const parsed = Date.parse(createdAt);
  if (Number.isNaN(parsed)) return "";
  const mins = Math.max(1, Math.floor((nowMs - parsed) / 60_000));
  if (mins < 60) return `${mins}m elapsed`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return rem > 0 ? `${hrs}h ${rem}m elapsed` : `${hrs}h elapsed`;
}

export function formatUsd(amount?: number | null): string {
  if (amount === undefined || amount === null || Number.isNaN(amount)) return "—";
  return `$${amount.toFixed(2)}`;
}

export function formatEstimate(estimate?: SanitizedRun["estimate"] | null): string {
  if (!estimate) return "—";
  return `$${estimate.low.toFixed(2)}–$${estimate.high.toFixed(2)}`;
}

export function formatCap(cap?: number | "none", prefix = "$"): string {
  if (cap === undefined || cap === "none") return "No limit";
  if (prefix === "$") return `$${cap.toFixed(2)}`;
  return `${cap}${prefix}`;
}

export interface SwarmWorkGroupCard {
  id: string;
  title: string;
  owners: string[];
  stateLabel: string;
  tone: SwarmTone;
  percent: number;
  subtitle: string;
  note?: string;
}

function taskStateToMeta(state?: string): { label: string; tone: SwarmTone; defaultPct: number } {
  switch (state) {
    case "done":
    case "completed":
      return { label: "Done", tone: "success", defaultPct: 100 };
    case "active":
    case "inProgress":
    case "working":
      return { label: "Working", tone: "info", defaultPct: 60 };
    case "needs_you":
      return { label: "Needs you", tone: "warning", defaultPct: 50 };
    case "blocked":
    case "waiting":
      return { label: "Waiting", tone: "warning", defaultPct: 35 };
    case "review":
      return { label: "Review", tone: "accent", defaultPct: 85 };
    case "failed":
      return { label: "Failed", tone: "danger", defaultPct: 25 };
    case "queued":
    case "pending":
    default:
      return { label: "Queued", tone: "muted", defaultPct: 0 };
  }
}

export function deriveWorkGroups(
  swarm: SanitizedSwarmOverview | null,
  members: readonly SanitizedSwarmMember[],
): SwarmWorkGroupCard[] {
  const publishedTasks: readonly SwarmOverviewTask[] = swarm?.overview?.overview?.tasks ?? [];
  if (publishedTasks.length > 0) {
    return publishedTasks.map((task) => {
      const meta = taskStateToMeta(task.state);
      const percent = task.progress && task.progress.total > 0
        ? Math.min(100, Math.max(0, Math.round((task.progress.done / task.progress.total) * 100)))
        : meta.defaultPct;
      const subtitle = task.progress
        ? `${task.progress.done}/${task.progress.total} complete`
        : task.note || meta.label;
      return {
        id: task.id,
        title: task.title,
        owners: task.owners,
        stateLabel: meta.label,
        tone: meta.tone,
        percent,
        subtitle,
        note: task.note,
      };
    });
  }

  const planTasks: readonly SwarmPlanTask[] = swarm?.tasks ?? [];
  if (planTasks.length > 0) {
    return planTasks.map((task) => {
      const meta = taskStateToMeta(task.status);
      return {
        id: task.id,
        title: task.title,
        owners: task.owner ? [task.owner] : [],
        stateLabel: meta.label,
        tone: meta.tone,
        percent: meta.defaultPct,
        subtitle: task.dependsOn.length > 0 ? `Depends on ${task.dependsOn.join(", ")}` : meta.label,
      };
    });
  }

  // Fallback: synthesize from live workers.
  return members
    .filter((m) => m.name !== "coordinator" && m.state !== "killed")
    .map((member) => {
      const meta = memberStateMeta(member.state);
      const percent = member.state === "done" ? 100 : member.state === "working" ? 55 : member.state === "waiting" ? 40 : 15;
      return {
        id: member.id,
        title: member.role || member.name,
        owners: [member.name],
        stateLabel: meta.label[0]!.toUpperCase() + meta.label.slice(1),
        tone: meta.tone,
        percent,
        subtitle: member.ownedSlice || `${shortModelName(member.model)} · ${member.workspaceMode}`,
      };
    });
}

export interface SwarmArtifactTimelineItem {
  seq: number;
  title: string;
  sender: string;
  createdAt: string;
  kind: "screenshot" | "code" | "checkpoint";
  summary: string;
  badge: string;
}

export function deriveArtifactTimeline(
  messages: readonly SwarmBoardMessage[],
): SwarmArtifactTimelineItem[] {
  const items: SwarmArtifactTimelineItem[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.isControl) continue;
    const text = msg.text.trim();
    if (!text) continue;
    const hasScreenshot = /\.(png|jpg|jpeg|webp|gif)\b|screenshot|superdesign|board spec|draft/i.test(text)
      || (msg.tags ?? []).some((t) => /screenshot|design|visual/i.test(t));
    const hasCodeArtifact = /\b(commit|pr|diff|cargo test|vitest|tsc|contract|\.tsx?|\.rs)\b/i.test(text)
      || (msg.tags ?? []).some((t) => /contract|artifact|test|ship|done/i.test(t));

    if (!msg.isDone && !hasScreenshot && !hasCodeArtifact && !(msg.tags && msg.tags.length > 0)) {
      continue;
    }

    const firstLine = text.split("\n")[0]!.replace(/^@[a-zA-Z0-9._-]+\s+/, "").trim();
    const title = firstLine.length > 52 ? `${firstLine.slice(0, 51)}…` : firstLine || `Update #${msg.seq}`;
    const kind: SwarmArtifactTimelineItem["kind"] = hasScreenshot
      ? "screenshot"
      : hasCodeArtifact
        ? "code"
        : "checkpoint";
    const badge = msg.tags && msg.tags.length > 0
      ? msg.tags.slice(0, 2).join(" · ")
      : kind === "screenshot"
        ? "Screenshot / design"
        : msg.isDone
          ? "Completed"
          : "Artifact";
    items.push({
      seq: msg.seq,
      title,
      sender: msg.sender,
      createdAt: msg.createdAt,
      kind,
      summary: text.length > 96 ? `${text.slice(0, 95)}…` : text,
      badge,
    });
    if (items.length >= 12) break;
  }
  return items;
}

export interface SwarmDagNode {
  id: string;
  title: string;
  owner?: string;
  statusLabel: string;
  tone: SwarmTone;
  depth: number;
  dependsOn: string[];
  dependents: string[];
  note?: string;
  member?: SanitizedSwarmMember;
}

export interface SwarmDagStage {
  stage: number;
  nodes: SwarmDagNode[];
}

export function buildSwarmDagStages(
  swarm: SanitizedSwarmOverview | null,
  members: readonly SanitizedSwarmMember[],
): SwarmDagStage[] {
  const memberByName = new Map<string, SanitizedSwarmMember>();
  for (const member of members) {
    memberByName.set(member.name, member);
  }

  const tasks = swarm?.tasks ?? [];
  if (tasks.length > 0) {
    const byId = new Map(tasks.map((t) => [t.id, t]));
    const dependentsMap = new Map<string, string[]>();
    for (const t of tasks) dependentsMap.set(t.id, []);
    for (const t of tasks) {
      for (const dep of t.dependsOn) {
        dependentsMap.get(dep)?.push(t.id);
      }
    }
    const memo = new Map<string, number>();
    const visiting = new Set<string>();
    const depthOf = (id: string): number => {
      const cached = memo.get(id);
      if (cached !== undefined) return cached;
      if (visiting.has(id)) return 0;
      visiting.add(id);
      const task = byId.get(id);
      let maxParent = -1;
      if (task) {
        for (const dep of task.dependsOn) {
          if (byId.has(dep)) maxParent = Math.max(maxParent, depthOf(dep));
        }
      }
      visiting.delete(id);
      const d = maxParent + 1;
      memo.set(id, d);
      return d;
    };

    const grouped = new Map<number, SwarmDagNode[]>();
    for (const task of tasks) {
      const depth = depthOf(task.id);
      const meta = taskStateToMeta(task.status);
      const member = task.owner ? memberByName.get(task.owner) : undefined;
      const node: SwarmDagNode = {
        id: task.id,
        title: task.title,
        owner: task.owner,
        statusLabel: meta.label,
        tone: meta.tone,
        depth,
        dependsOn: [...task.dependsOn],
        dependents: [...(dependentsMap.get(task.id) ?? [])],
        member,
      };
      const list = grouped.get(depth) ?? [];
      list.push(node);
      grouped.set(depth, list);
    }

    return [...grouped.entries()]
      .sort(([a], [b]) => a - b)
      .map(([depth, nodes]) => ({ stage: depth + 1, nodes }));
  }

  // Fallback: stage 1 = coordinator, stage 2 = active/waiting workers, stage 3 = done/stopped workers.
  const stages: SwarmDagStage[] = [];
  const coord = members.filter((m) => m.name === "coordinator" || m.role.toLowerCase() === "coordinator");
  const activeWorkers = members.filter((m) => !coord.includes(m) && (m.state === "working" || m.state === "waiting" || m.state === "blocked"));
  const otherWorkers = members.filter((m) => !coord.includes(m) && !activeWorkers.includes(m) && m.state !== "killed");

  const toNode = (m: SanitizedSwarmMember, depth: number, deps: string[] = []): SwarmDagNode => {
    const meta = memberStateMeta(m.state);
    return {
      id: m.id,
      title: m.role && m.role !== m.name ? `${m.name} · ${m.role}` : `@${m.name}`,
      owner: m.name,
      statusLabel: meta.label,
      tone: meta.tone,
      depth,
      dependsOn: deps,
      dependents: [],
      note: m.ownedSlice || undefined,
      member: m,
    };
  };

  if (coord.length > 0) {
    stages.push({ stage: 1, nodes: coord.map((m) => toNode(m, 0)) });
  }
  if (activeWorkers.length > 0) {
    const depNames = coord.map((c) => c.name);
    stages.push({ stage: stages.length + 1, nodes: activeWorkers.map((m) => toNode(m, stages.length, depNames)) });
  }
  if (otherWorkers.length > 0) {
    stages.push({ stage: stages.length + 1, nodes: otherWorkers.map((m) => toNode(m, stages.length)) });
  }
  return stages;
}

export interface SwarmMentionEdge {
  key: string;
  from: string;
  to: string;
  count: number;
  latestSeq: number;
  latestText: string;
  isHandoff: boolean;
}

export function buildMentionEdges(messages: readonly SwarmBoardMessage[]): SwarmMentionEdge[] {
  const byPair = new Map<string, SwarmMentionEdge>();
  for (const msg of messages) {
    if (msg.isControl) continue;
    const targets = msg.mentions.length > 0 ? msg.mentions : [];
    for (const rawTarget of targets) {
      const to = rawTarget.replace(/^@+/, "");
      if (!to) continue;
      const key = `${msg.sender}->${to}`;
      const isHandoff = msg.isDone || /\b(handoff|done|ready|unblock|merged|commit|finished)\b/i.test(msg.text);
      const prev = byPair.get(key);
      if (prev) {
        prev.count += 1;
        if (msg.seq >= prev.latestSeq) {
          prev.latestSeq = msg.seq;
          prev.latestText = msg.text;
          prev.isHandoff = prev.isHandoff || isHandoff;
        }
      } else {
        byPair.set(key, {
          key,
          from: msg.sender,
          to,
          count: 1,
          latestSeq: msg.seq,
          latestText: msg.text,
          isHandoff,
        });
      }
    }
  }
  return [...byPair.values()].sort((a, b) => b.latestSeq - a.latestSeq);
}

export type MessageSegment =
  | { kind: "text"; value: string }
  | { kind: "mention"; value: string }
  | { kind: "code"; value: string };

export function parseMessageSegments(text: string): MessageSegment[] {
  const segments: MessageSegment[] = [];
  const regex = /(@[a-zA-Z0-9._-]+|`[^`]+`)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match.index > last) {
      segments.push({ kind: "text", value: text.slice(last, match.index) });
    }
    const token = match[0]!;
    if (token.startsWith("@")) {
      segments.push({ kind: "mention", value: token });
    } else {
      segments.push({ kind: "code", value: token.slice(1, -1) });
    }
    last = regex.lastIndex;
  }
  if (last < text.length) {
    segments.push({ kind: "text", value: text.slice(last) });
  }
  return segments.length > 0 ? segments : [{ kind: "text", value: text }];
}

const RUN_PRIORITY: Record<RunState, number> = {
  awaitingApproval: 0,
  needsYou: 1,
  running: 2,
  verifying: 3,
  merging: 4,
  planned: 5,
  failed: 6,
  done: 7,
  stopped: 8,
};

export function selectPrimarySessionRun(runs: readonly SanitizedRun[]): SanitizedRun | null {
  if (runs.length === 0) return null;
  return [...runs].sort((a, b) => {
    const pa = RUN_PRIORITY[a.state] ?? 99;
    const pb = RUN_PRIORITY[b.state] ?? 99;
    if (pa !== pb) return pa - pb;
    return (b.modified || b.created).localeCompare(a.modified || a.created);
  })[0] ?? null;
}

export function overallSwarmPercent(
  swarm: SanitizedSwarmOverview | null,
  groups: readonly SwarmWorkGroupCard[],
): number {
  if (groups.length > 0) {
    const sum = groups.reduce((acc, g) => acc + g.percent, 0);
    return Math.round(sum / groups.length);
  }
  const counts = swarm?.memberCounts;
  if (!counts || counts.total === 0) return 0;
  return Math.round((counts.done / counts.total) * 100);
}
