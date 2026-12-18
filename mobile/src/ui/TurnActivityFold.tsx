import { useEffect, useMemo, useState } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import {
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleX,
  FileCode2,
  FolderOpen,
  Globe,
  Search,
  Sparkles,
  Terminal,
  Wrench,
} from "lucide-react-native";
import { lastActivityTs, type ToolCall, type Turn, type WorkItem } from "@terminalx/portable/transcript";
import { Spinner } from "./Spinner";
import { useTheme } from "./theme";
import { callCommand, callDescription, commandFirstLine } from "./transcript-rows";
import { RunningStepsBox, summarizeTurnSteps, type RunningStepItem } from "./RunningStepsBox";

/** Bounded height for expanded work/activity list on mobile (smaller than desktop's 360px). */
export const MOBILE_ACTIVITY_MAX_HEIGHT = 240;

const MAX_OUTPUT_CHARS = 4_000;
const SHELL_NAMES = new Set(["Bash", "shell", "exec_command", "local_shell", "run_command", "run_shell_command", "execute", "commandExecution", "terminal"]);
const LIST_DIR_NAMES = new Set(["list_dir", "ListDir", "find_by_name", "Glob", "LS"]);
const READ_NAMES = new Set(["Read", "read", "read_file", "view_file", "view_file_outline", "view_code_item", "read_resource"]);
const EDIT_NAMES = new Set(["Edit", "Write", "MultiEdit", "edit", "write", "edit_file", "write_file", "apply_patch", "fileChange", "replace_file_content", "multi_replace_file_content", "NotebookEdit"]);
const SEARCH_NAMES = new Set(["Grep", "grep_search", "Search", "search", "Ripgrep", "codebase_search", "ToolSearch", "tool_search"]);
const WEB_NAMES = new Set(["WebFetch", "WebSearch", "fetch", "search_web", "web_search", "webSearch", "read_url_content"]);
const GENERIC_FALLBACKS = new Set([
  "used a tool",
  "used tool",
  "running tool",
  "ran a command",
  "read a file",
  "edited a file",
  "searched once",
  "looked something up on the web",
  "started an agent",
  "updated the plan",
  "asked a question",
]);

const NAMED_TOOL_VERBS: Record<string, { running: string; done: string }> = {
  update_steps: { running: "Updating checklist", done: "Updated checklist" },
  TodoWrite: { running: "Updating checklist", done: "Updated checklist" },
  update_plan: { running: "Updating plan", done: "Updated plan" },
  manage_task: { running: "Managing task", done: "Checked task" },
  manage_swarm: { running: "Updating swarm", done: "Updated swarm" },
  swarm: { running: "Updating swarm", done: "Updated swarm" },
  post_message: { running: "Posting to board", done: "Posted to board" },
  read_board: { running: "Reading swarm board", done: "Read swarm board" },
  swarm_wait: { running: "Waiting on swarm", done: "Waited on swarm" },
  ask_question: { running: "Asking question", done: "Asked question" },
  AskUserQuestion: { running: "Asking question", done: "Asked question" },
  schedule: { running: "Scheduling task", done: "Scheduled task" },
  send_message: { running: "Sending message", done: "Sent message" },
  manage_subagents: { running: "Managing agents", done: "Checked agents" },
};

/** Format elapsed seconds matching desktop chat composer ("2s", "1m 14s", "1h 2m"). */
export function formatElapsedSeconds(totalSeconds: number): string {
  const secs = Math.max(1, Math.floor(totalSeconds));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  if (mins < 60) return remSecs > 0 ? `${mins}m ${remSecs}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export function turnDurationSeconds(turn: Turn, nowMs: number): number | null {
  const explicit = turn.completed?.durationMs;
  if (explicit != null && Number.isFinite(explicit) && explicit >= 0) return Math.max(1, Math.round(explicit / 1000));
  const startMs = Date.parse(turn.ts);
  if (!Number.isFinite(startMs) || startMs <= 0) return null;
  // A failed or stopped turn ends where the agent last worked, not when its end was noticed.
  const endIso = turn.completed && turn.completed.status !== "ok" ? lastActivityTs(turn.work) : turn.completed?.ts;
  if (turn.completed) {
    const endMs = endIso ? Date.parse(endIso) : NaN;
    // An ended turn never falls back to the live counter.
    return Number.isFinite(endMs) && endMs >= startMs ? Math.max(1, Math.round((endMs - startMs) / 1000)) : null;
  }
  if (turn.live) {
    return Math.max(1, Math.floor(Math.max(0, nowMs - startMs) / 1000));
  }
  return null;
}

export type ActivityToolCategory = "command" | "list_dir" | "read" | "edit" | "search" | "web" | "agent" | "tool";

function normalizeName(name: string): string {
  const trimmed = name.trim();
  const dunder = trimmed.lastIndexOf("__");
  const afterDunder = dunder >= 0 ? trimmed.slice(dunder + 2) : trimmed;
  const colon = afterDunder.lastIndexOf(":");
  return colon >= 0 ? afterDunder.slice(colon + 1) : afterDunder;
}

function humanizeToolName(name: string): string {
  const base = normalizeName(name);
  if (!base || base.toLowerCase() === "tool" || base.toLowerCase() === "mcptoolcall") return "";
  const spaced = base
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : "";
}

function shortenPathPreview(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.includes("/") || trimmed.includes(" ")) return trimmed;
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.length <= 3) return trimmed;
  return parts.slice(-2).join("/");
}

function structuredToolSummary(call: ToolCall): string | null {
  const input = call.input && typeof call.input === "object" ? (call.input as Record<string, unknown>) : null;
  if (input) {
    for (const key of ["toolSummary", "description", "justification", "summary", "title"]) {
      const value = input[key];
      if (typeof value === "string" && value.trim()) return commandFirstLine(value).line;
    }
  }
  const title = call.title?.trim();
  if (title && title !== call.name && !GENERIC_FALLBACKS.has(title.toLowerCase())) {
    return commandFirstLine(title).line;
  }
  return null;
}

export function classifyToolCall(call: ToolCall): ActivityToolCategory {
  const base = normalizeName(call.name);
  if (LIST_DIR_NAMES.has(base)) return "list_dir";
  if (call.toolType === "shell" || SHELL_NAMES.has(base)) {
    const cmd = callCommand(call)?.trim() ?? "";
    if (/^(?:ls|find|tree)\b/.test(cmd) && !cmd.includes("&&") && !cmd.includes("|")) {
      return "list_dir";
    }
    return "command";
  }
  if (call.toolType === "file_read" || READ_NAMES.has(base)) return "read";
  if (call.toolType === "file_edit" || call.toolType === "file_write" || EDIT_NAMES.has(base)) return "edit";
  if (call.toolType === "search" || SEARCH_NAMES.has(base)) return "search";
  if (call.toolType === "web" || WEB_NAMES.has(base)) return "web";
  if (call.toolType === "subagent_spawn" || base === "Agent" || base === "Task" || base === "invoke_subagent") return "agent";
  return "tool";
}

const VERB_LABELS: Record<ActivityToolCategory, { running: string; done: string }> = {
  command: { running: "Running command", done: "Ran command" },
  list_dir: { running: "Listing directory", done: "Listed directory" },
  read: { running: "Reading file", done: "Read file" },
  edit: { running: "Editing file", done: "Edited file" },
  search: { running: "Searching", done: "Searched" },
  web: { running: "Searching web", done: "Searched web" },
  agent: { running: "Running agent", done: "Ran agent" },
  tool: { running: "Running tool", done: "Used tool" },
};

export function activityCallTitle(call: ToolCall): { verb: string; preview: string | null; running: boolean; failed: boolean } {
  const running = !call.result && !call.abandoned;
  const failed = Boolean(call.result?.isError);
  const base = normalizeName(call.name);
  const category = classifyToolCall(call);
  const summary = structuredToolSummary(call);
  const cmd = callCommand(call);
  const namedVerb = NAMED_TOOL_VERBS[base];

  let verb: string;
  if (namedVerb) {
    verb = running ? namedVerb.running : namedVerb.done;
  } else if (category !== "tool") {
    verb = running ? VERB_LABELS[category].running : VERB_LABELS[category].done;
  } else if (summary) {
    verb = summary;
  } else {
    const humanized = humanizeToolName(call.name);
    verb = humanized || (running ? VERB_LABELS.tool.running : VERB_LABELS.tool.done);
  }

  let rawPreview: string | null = null;
  if (category === "read" || category === "edit" || category === "list_dir") {
    rawPreview = cmd ? shortenPathPreview(commandFirstLine(cmd).line) : summary;
  } else if (category === "command") {
    rawPreview = summary ?? (cmd ? commandFirstLine(cmd).line : null);
  } else if (cmd) {
    rawPreview = commandFirstLine(cmd).line;
  } else if (summary && summary.toLowerCase() !== verb.toLowerCase()) {
    rawPreview = summary;
  } else {
    const desc = callDescription(call);
    if (!GENERIC_FALLBACKS.has(desc.toLowerCase()) && desc.toLowerCase() !== verb.toLowerCase()) {
      rawPreview = desc;
    }
  }
  const preview = rawPreview && !GENERIC_FALLBACKS.has(rawPreview.toLowerCase()) && rawPreview.toLowerCase() !== verb.toLowerCase()
    ? rawPreview
    : null;
  return { verb, preview, running, failed };
}

function CategoryIcon({ category, color }: { category: ActivityToolCategory; color: string }) {
  switch (category) {
    case "command": return <Terminal size={13} color={color} />;
    case "list_dir": return <FolderOpen size={13} color={color} />;
    case "read":
    case "edit": return <FileCode2 size={13} color={color} />;
    case "search": return <Search size={13} color={color} />;
    case "web": return <Globe size={13} color={color} />;
    case "agent": return <Sparkles size={13} color={color} />;
    default: return <Wrench size={13} color={color} />;
  }
}

function formatToolArgs(input: unknown): string | null {
  if (!input || typeof input !== "object") return null;
  try {
    const raw = JSON.stringify(input, null, 2);
    if (!raw || raw === "{}" || raw === "[]") return null;
    return raw.length > 1_200 ? `${raw.slice(0, 1_200)}…` : raw;
  } catch {
    return null;
  }
}

type FlatActivityEntry =
  | { key: string; kind: "call"; call: ToolCall }
  | { key: string; kind: "reasoning"; text: string }
  | { key: string; kind: "subagent"; label: string; done: boolean };

function flattenActivityItems(items: readonly WorkItem[]): FlatActivityEntry[] {
  const entries: FlatActivityEntry[] = [];
  for (const item of items) {
    if (item.kind === "tool") {
      entries.push({ key: `call:${item.call.callId || item.key}`, kind: "call", call: item.call });
    } else if (item.kind === "tool_group") {
      for (const call of item.calls) {
        entries.push({ key: `call:${call.callId}`, kind: "call", call });
      }
    } else if (item.kind === "reasoning" && item.text.trim()) {
      entries.push({ key: item.key, kind: "reasoning", text: item.text.trim() });
    } else if (item.kind === "subagent") {
      entries.push({ key: item.key, kind: "subagent", label: item.label ?? "Background agent", done: Boolean(item.done) });
    }
  }
  return entries;
}

function ToolActivityStepRow({ call, first }: { call: ToolCall; first: boolean }) {
  const { palette } = useTheme();
  const [open, setOpen] = useState(Boolean(call.result?.safetyCheck));
  const category = classifyToolCall(call);
  const { verb, preview, running, failed } = activityCallTitle(call);
  const fullCommand = callCommand(call);
  const fallbackArgs = !fullCommand ? formatToolArgs(call.input) : null;
  const rawOutput = call.result?.text?.trim() ?? "";
  const output = rawOutput.length > MAX_OUTPUT_CHARS
    ? `${rawOutput.slice(0, MAX_OUTPUT_CHARS)}\n… (truncated)`
    : rawOutput;
  const safetyCheck = call.result?.safetyCheck;
  const hasDetail = Boolean(fullCommand || fallbackArgs || output || safetyCheck);
  const iconColor = failed ? palette.danger : running ? palette.accent : palette.muted;

  return (
    <View style={[styles.stepWrap, !first && [styles.stepDivider, { borderTopColor: palette.border }]]}>
      <Pressable
        testID={`activity-step-${call.callId}`}
        accessibilityRole="button"
        accessibilityLabel={preview ? `${verb}: ${preview}` : verb}
        accessibilityState={{ expanded: open }}
        disabled={!hasDetail}
        onPress={() => setOpen((v) => !v)}
        style={styles.stepHeader}
      >
        <View style={styles.stepLead}>
          {running ? <Spinner size={12} color={palette.accent} /> : <CategoryIcon category={category} color={iconColor} />}
        </View>
        <View style={styles.stepTextCol}>
          <Text numberOfLines={1} style={[styles.stepVerb, { color: failed ? palette.danger : palette.ink }]}>
            {verb}
          </Text>
          {preview ? (
            <Text numberOfLines={1} ellipsizeMode="middle" style={[styles.stepPreview, { color: palette.muted }]}>
              {preview}
            </Text>
          ) : null}
        </View>
        {hasDetail ? (
          open ? <ChevronDown size={14} color={palette.muted} /> : <ChevronRight size={14} color={palette.faint} />
        ) : null}
      </Pressable>
      {open && hasDetail ? (
        <View testID="turn-activity-step-detail" style={[styles.detailBox, { backgroundColor: palette.raised, borderColor: palette.border }]}>
          {fullCommand ? (
            <View style={styles.detailSection}>
              <Text style={[styles.detailLabel, { color: palette.faint }]}>
                {category === "command" || category === "list_dir" ? "Command" : "Target"}
              </Text>
              <Text selectable testID="activity-step-command" style={[styles.mono, { color: palette.ink }]}>
                {fullCommand}
              </Text>
            </View>
          ) : fallbackArgs ? (
            <View style={styles.detailSection}>
              <Text style={[styles.detailLabel, { color: palette.faint }]}>Input</Text>
              <Text selectable style={[styles.mono, { color: palette.ink }]}>
                {fallbackArgs}
              </Text>
            </View>
          ) : null}
          {safetyCheck ? (
            <Text testID="tool-safety-check" style={[styles.safetyText, { color: palette.warning }]}>
              {safetyCheck}
            </Text>
          ) : null}
          {output ? (
            <View style={styles.detailSection}>
              <Text style={[styles.detailLabel, { color: failed ? palette.danger : palette.faint }]}>
                {failed ? "Error" : "Output"}
              </Text>
              <Text selectable testID="activity-step-output" style={[styles.mono, { color: failed ? palette.danger : palette.muted }]}>
                {output}
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function ReasoningActivityRow({ text, first }: { text: string; first: boolean }) {
  const { palette } = useTheme();
  const [open, setOpen] = useState(false);
  const firstLine = commandFirstLine(text).line;
  return (
    <View style={[styles.stepWrap, !first && [styles.stepDivider, { borderTopColor: palette.border }]]}>
      <Pressable
        testID="activity-step-reasoning"
        accessibilityRole="button"
        accessibilityLabel={`Thought: ${firstLine}`}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen((v) => !v)}
        style={styles.stepHeader}
      >
        <View style={styles.stepLead}>
          <Brain size={13} color={palette.muted} />
        </View>
        <View style={styles.stepTextCol}>
          <Text numberOfLines={1} style={[styles.stepVerb, { color: palette.ink }]}>Thought</Text>
          <Text numberOfLines={1} style={[styles.stepPreview, { color: palette.muted }]}>{firstLine}</Text>
        </View>
        {open ? <ChevronDown size={14} color={palette.muted} /> : <ChevronRight size={14} color={palette.faint} />}
      </Pressable>
      {open ? (
        <View testID="turn-activity-step-detail" style={[styles.detailBox, { backgroundColor: palette.raised, borderColor: palette.border }]}>
          <Text selectable style={[styles.reasoningBody, { color: palette.muted }]}>{text}</Text>
        </View>
      ) : null}
    </View>
  );
}

export function activityFoldLabel(turn: Turn, entriesCount: number, nowMs: number): string {
  const secs = turnDurationSeconds(turn, nowMs);
  if (turn.live) {
    return secs !== null ? `Working for ${formatElapsedSeconds(secs)}` : "Working";
  }
  const status = turn.completed?.status;
  if (status === "aborted") {
    return secs !== null ? `Stopped after ${formatElapsedSeconds(secs)}` : "Stopped";
  }
  if (status === "error") {
    return secs !== null ? `Failed after ${formatElapsedSeconds(secs)}` : "Failed";
  }
  if (secs !== null) return `Worked for ${formatElapsedSeconds(secs)}`;
  if (entriesCount > 0) return `Worked · ${entriesCount} ${entriesCount === 1 ? "step" : "steps"}`;
  return "Worked";
}

/**
 * Desktop-parity expandable work fold for mobile:
 * - Collapsed: "Working for 2s >" (live ticking) or "Worked for 13s > · 4/4 steps"
 * - Level 1 expanded: bounded scrollable list (`maxHeight: 240`) of readable steps
 *   ("Running command", "Listing directory", "Reading file", "Thought", etc.)
 * - Level 2 expanded: tapping any step reveals its actual command/target and output.
 */
export function TurnActivityFold({
  turn,
  items,
  steps,
  focus,
  showLiveSteps = false,
}: {
  turn: Turn;
  items: readonly WorkItem[];
  steps: readonly RunningStepItem[] | null;
  focus: string | null;
  /** Pin `RunningStepsBox` inline above the live fold (off by default when `ComposerStepsPanel` already renders live tasks above the composer). */
  showLiveSteps?: boolean;
}) {
  const { palette } = useTheme();
  const entries = useMemo(() => flattenActivityItems(items), [items]);
  const [expanded, setExpanded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!turn.live) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1_000);
    return () => clearInterval(id);
  }, [turn.live]);

  const label = activityFoldLabel(turn, entries.length, nowMs);
  const stepsSummary = useMemo(() => (steps && !turn.live ? summarizeTurnSteps(steps) : null), [steps, turn.live]);
  const hasFoldContent = entries.length > 0 || Boolean(focus) || Boolean(steps && !turn.live);

  return (
    <View testID="turn-activity-fold" style={styles.container}>
      {/* Optionally pin the checklist box right above the live fold header when no composer steps panel is shown. */}
      {showLiveSteps && turn.live && steps && steps.length > 0 ? <RunningStepsBox steps={steps} active={true} /> : null}

      {hasFoldContent ? (
        <Pressable
          testID="turn-activity-fold-header"
          accessibilityRole="button"
          accessibilityLabel={stepsSummary ? `${label}, ${stepsSummary.label}` : label}
          accessibilityState={{ expanded }}
          hitSlop={{ top: 8, bottom: 8 }}
          onPress={() => setExpanded((value) => !value)}
          style={styles.header}
        >
          {turn.live ? <Spinner size={13} color={palette.muted} /> : null}
          <Text numberOfLines={1} style={[styles.headerLabel, { color: expanded ? palette.ink : palette.muted }]}>
            {label}
          </Text>
          {expanded ? <ChevronDown size={14} color={palette.muted} /> : <ChevronRight size={14} color={palette.faint} />}
          {stepsSummary ? (
            <View testID="turn-fold-steps-summary" style={styles.stepsSummaryPill}>
              {stepsSummary.failed > 0 ? (
                <CircleX size={12} color={palette.danger} />
              ) : stepsSummary.allDone ? (
                <CheckCircle2 size={12} color={palette.success} />
              ) : (
                <Circle size={12} color={palette.faint} />
              )}
              <Text style={[styles.stepsSummaryText, { color: palette.faint }]}>{stepsSummary.label}</Text>
            </View>
          ) : null}
        </Pressable>
      ) : turn.live ? (
        <View testID="turn-activity-working-line" style={styles.header}>
          <Spinner size={13} color={palette.muted} />
          <Text numberOfLines={1} style={[styles.headerLabel, { color: palette.muted }]}>
            {label}
          </Text>
        </View>
      ) : null}

      {expanded && hasFoldContent ? (
        <ScrollView
          testID="turn-activity-fold-body"
          nestedScrollEnabled
          style={[styles.bodyScroll, { borderColor: palette.border, backgroundColor: palette.card }]}
          contentContainerStyle={styles.bodyContent}
        >
          {focus ? (
            <Text testID="turn-activity-focus" style={[styles.focusText, { color: palette.muted }]}>
              {focus}
            </Text>
          ) : null}
          {!turn.live && steps && steps.length > 0 ? (
            <View style={styles.completedStepsWrap}>
              <RunningStepsBox steps={steps} active={false} />
            </View>
          ) : null}
          {entries.map((entry, index) => {
            const first = index === 0;
            if (entry.kind === "call") {
              return <ToolActivityStepRow key={entry.key} call={entry.call} first={first} />;
            }
            if (entry.kind === "reasoning") {
              return <ReasoningActivityRow key={entry.key} text={entry.text} first={first} />;
            }
            return (
              <View key={entry.key} style={[styles.stepWrap, !first && [styles.stepDivider, { borderTopColor: palette.border }]]}>
                <View style={styles.stepHeader}>
                  <View style={styles.stepLead}>
                    {entry.done ? <Sparkles size={13} color={palette.muted} /> : <Spinner size={12} color={palette.accent} />}
                  </View>
                  <Text numberOfLines={1} style={[styles.stepVerb, { color: palette.ink }]}>
                    {`${entry.label} · ${entry.done ? "done" : "working"}`}
                  </Text>
                </View>
              </View>
            );
          })}
        </ScrollView>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 8,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 28,
    alignSelf: "flex-start",
    maxWidth: "100%",
  },
  headerLabel: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "500",
    fontVariant: ["tabular-nums"],
    flexShrink: 1,
  },
  stepsSummaryPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    marginLeft: 4,
  },
  stepsSummaryText: {
    fontSize: 12,
    lineHeight: 16,
    fontVariant: ["tabular-nums"],
  },
  bodyScroll: {
    maxHeight: MOBILE_ACTIVITY_MAX_HEIGHT,
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 14,
    borderCurve: "continuous",
  },
  bodyContent: {
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 6,
  },
  focusText: {
    fontSize: 13,
    lineHeight: 18,
    paddingBottom: 4,
  },
  completedStepsWrap: {
    marginBottom: 4,
  },
  stepWrap: {
    gap: 6,
  },
  stepDivider: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: 8,
  },
  stepHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    minHeight: 26,
  },
  stepLead: {
    width: 16,
    alignItems: "center",
  },
  stepTextCol: {
    flex: 1,
    gap: 1,
  },
  stepVerb: {
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "600",
  },
  stepPreview: {
    fontSize: 12,
    lineHeight: 16,
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
  },
  detailBox: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: 10,
    borderCurve: "continuous",
    paddingHorizontal: 10,
    paddingVertical: 8,
    gap: 8,
    marginLeft: 24,
  },
  detailSection: {
    gap: 3,
  },
  detailLabel: {
    fontSize: 11,
    lineHeight: 14,
    fontWeight: "600",
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  mono: {
    fontFamily: Platform.select({ ios: "Menlo", default: "monospace" }),
    fontSize: 11,
    lineHeight: 16,
  },
  safetyText: {
    fontSize: 12,
    lineHeight: 17,
  },
  reasoningBody: {
    fontSize: 12,
    lineHeight: 18,
  },
});
