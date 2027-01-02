import rules from "./sessionStatusRules.json";

/**
 * `turn_failed`: the last turn ended in an error and nobody has looked since. It comes only with a `completed` tab.
 * `going_on`: the turn was cut off and the chat goes on by itself. It is sent as `in_progress`, so that a version that
 * does not know the word says "Working".
 */
export type AgentActivity = "needs_permission" | "needs_answer" | "review_plan" | "setting_up" | "setup_failed" | "stopping" | "background" | "turn_failed" | "going_on";
export interface StatusTab {
  status: "idle" | "in_progress" | "completed" | "waiting";
  activity?: AgentActivity | null;
}
export interface BranchStatus {
  /** The branch this observation belongs to. Never apply it to another branch. */
  branch: string;
  checked: boolean;
  /** True only when the observed local branch tip equals the associated PR head. */
  headMatches?: boolean | null;
  pr?: {
    number: number;
    state: string;
    draft: boolean;
    mergeable: string;
    mergeStateStatus: string;
    checks: string | null;
    inMergeQueue: boolean;
  } | null;
}
/**
 * What the session's workspace holds, as the runtime last read it: changes not
 * committed, commits its default branch does not have, or neither. Absent or
 * null while unknown, and for a session that does not carry its branch.
 */
export type WorkState = "uncommitted" | "committed" | "none";
export interface SessionStatusInput {
  tabs: readonly StatusTab[];
  branch?: string | null;
  branchStatus?: BranchStatus | null;
  work?: WorkState | null;
  /** False only when nothing has been sent to the agent yet. Absent is unknown. */
  started?: boolean | null;
  /** Another session on this branch carries its PR and workspace state (see `sharedBranchSessions`). */
  sharedBranch?: boolean | null;
}
export interface StatusDescription {
  id: string;
  /** The row label: one of the screens' set (Working, Needs approval, …). */
  label: string;
  /** The model's own state behind the label, for tooltips and the detail pane. */
  detail: string;
  icon: string;
  color: string;
  tooltip: string;
  /** The open pull request the label is about, appended where the full label shows. */
  pr?: number | null;
}

type Rule = (typeof rules)[number];
type RuleId = Rule["id"];

function description({ id, label, detail, icon, color, tooltip }: Rule, pr: number | null = null): StatusDescription {
  return Object.freeze({ id, label, detail, icon, color, tooltip, pr });
}

export const SESSION_STATUSES: readonly StatusDescription[] = Object.freeze(rules.map((rule) => description(rule)));

const STATUS_BY_ID = Object.fromEntries(SESSION_STATUSES.map((status) => [status.id, status])) as Record<RuleId, StatusDescription>;
const STATUS_RANK = new Map<string, number>(SESSION_STATUSES.map((status, index) => [status.id, index]));

// Priority order of the 11 tab-scoped rules in `sessionStatusRules.json` (indices 0..10).
// Verified against the JSON decision table in `sessionStatus.test.ts`.
const TAB_STATUS_BY_RANK: readonly StatusDescription[] = [
  STATUS_BY_ID.needs_permission,
  STATUS_BY_ID.needs_answer,
  STATUS_BY_ID.review_plan,
  STATUS_BY_ID.setup_failed,
  STATUS_BY_ID.needs_attention,
  STATUS_BY_ID.stopping,
  STATUS_BY_ID.setting_up,
  STATUS_BY_ID.going_on,
  STATUS_BY_ID.working,
  STATUS_BY_ID.background,
  STATUS_BY_ID.turn_failed,
];

function withPr(base: StatusDescription, prNumber: number | null | undefined): StatusDescription {
  if (prNumber == null) return base;
  return Object.freeze({
    id: base.id,
    label: base.label,
    detail: base.detail,
    icon: base.icon,
    color: base.color,
    tooltip: base.tooltip,
    pr: prNumber,
  });
}

/**
 * Direct single-pass evaluator for `sessionStatusRules.json`.
 * Keeps `sessionStatusRules.json` as the source of truth for all status metadata
 * and avoids cloning `input` or interpreting path ASTs on every list refresh.
 * Parity with the JSON rule table is enforced by `sessionStatus.test.ts`.
 */
function select(input: SessionStatusInput): StatusDescription {
  const tabs = input.tabs;
  if (Array.isArray(tabs) && tabs.length > 0) {
    let tabRank = TAB_STATUS_BY_RANK.length;
    for (let i = 0; i < tabs.length; i += 1) {
      const tab = tabs[i];
      if (!tab) continue;
      const activity = tab.activity;
      if (activity === "needs_permission") return STATUS_BY_ID.needs_permission;
      if (activity === "needs_answer") {
        if (tabRank > 1) tabRank = 1;
      } else if (activity === "review_plan") {
        if (tabRank > 2) tabRank = 2;
      } else if (activity === "setup_failed") {
        if (tabRank > 3) tabRank = 3;
      } else if (activity === "stopping") {
        if (tabRank > 5) tabRank = 5;
      } else if (activity === "setting_up") {
        if (tabRank > 6) tabRank = 6;
      } else if (activity === "background") {
        if (tabRank > 9) tabRank = 9;
      }
      const status = tab.status;
      if (status === "waiting") {
        if ((activity === null || activity === undefined) && tabRank > 4) tabRank = 4;
      } else if (status === "in_progress") {
        const rank = activity === "going_on" ? 7 : 8;
        if (tabRank > rank) tabRank = rank;
      } else if (status === "completed" && activity === "turn_failed") {
        if (tabRank > 10) tabRank = 10;
      }
    }
    if (tabRank < TAB_STATUS_BY_RANK.length) return TAB_STATUS_BY_RANK[tabRank]!;
  }

  const bs = input.branchStatus;
  const knownBs = bs && bs.checked && bs.branch === input.branch ? bs : undefined;
  const pr = knownBs ? knownBs.pr : undefined;
  if (pr) {
    const state = pr.state;
    if (state === "MERGED" && knownBs!.headMatches === true) return STATUS_BY_ID.merged;
    if (state === "OPEN") {
      const num = pr.number;
      if (pr.mergeable === "CONFLICTING") return withPr(STATUS_BY_ID.merge_conflict, num);
      if (pr.checks === "FAILURE" || pr.checks === "ERROR") return withPr(STATUS_BY_ID.checks_failing, num);
      if (pr.inMergeQueue === true) return withPr(STATUS_BY_ID.in_merge_queue, num);
      if (pr.draft === true) return withPr(STATUS_BY_ID.draft, num);
      if (pr.checks === "PENDING" || pr.checks === "EXPECTED") return withPr(STATUS_BY_ID.checks_running, num);
      if (
        pr.mergeable === "MERGEABLE"
        && pr.mergeStateStatus === "CLEAN"
        && (pr.checks === "SUCCESS" || pr.checks === null)
        && knownBs!.headMatches === true
      ) {
        return withPr(STATUS_BY_ID.ready_to_merge, num);
      }
      return withPr(STATUS_BY_ID.open_pr, num);
    }
  }

  const work = input.work;
  if (work === "uncommitted") return STATUS_BY_ID.uncommitted;
  if (work === "committed" || (pr && pr.state === "MERGED" && knownBs!.headMatches === false)) {
    return STATUS_BY_ID.local_only;
  }
  if (input.started === false) return STATUS_BY_ID.not_started;
  if (input.sharedBranch === true) return STATUS_BY_ID.shares_branch;
  return STATUS_BY_ID.no_changes;
}

/**
 * One presentation status, independent of lifecycle, unread state or ownership.
 * Rules are ordered: attention, active agent work, the branch's PR, then the
 * workspace. The Rust CLI reads this same decision table; it has no separate precedence.
 */
export function sessionStatus(input: SessionStatusInput): StatusDescription {
  return select(input);
}

/** A collapsed branch row represents all its sessions; attention in any one wins. */
export function combinedSessionStatus(sessions: readonly SessionStatusInput[]): StatusDescription {
  let best: StatusDescription | undefined;
  let bestRank = Infinity;
  for (let i = 0; i < sessions.length; i += 1) {
    const status = select(sessions[i]!);
    const rank = STATUS_RANK.get(status.id) ?? SESSION_STATUSES.length;
    if (rank < bestRank) {
      best = status;
      bestRank = rank;
      if (rank === 0) return best;
    }
  }
  return best ?? STATUS_BY_ID.no_changes;
}

/** The full label, as the overview shows it: 'Checks failing · PR #781'. */
export function statusText(status: Pick<StatusDescription, "label" | "pr">): string {
  return status.pr ? `${status.label} · PR #${status.pr}` : status.label;
}

/** Tooltip text naming the model state behind the label, with the PR it is about. */
export function statusTooltip(status: Pick<StatusDescription, "tooltip" | "pr">): string {
  return status.pr ? `${status.tooltip} PR #${status.pr}.` : status.tooltip;
}

export interface BranchMember {
  id: string;
  /** The project the branch is in; branches of the same name in two projects are not shared. */
  project: string;
  branch?: string | null;
  /** When the session was last active: its latest message, else when it was made (RFC 3339). */
  activeAt: string;
}

/** RFC 3339 only, as the runtime's chrono parser reads it; anything else counts as the epoch. */
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const activeTime = (time: string) => (RFC3339.test(time) && Date.parse(time.replace(" ", "T"))) || 0;

/**
 * The reference statement of the shared-branch rule. The runtime applies its
 * Rust twin (`shared_branch_sessions`); both are checked against
 * `sharedBranchCases.json`, so the two cannot drift.
 *
 * Sessions on one branch share its PR and workspace: the most recently active
 * one carries them, the others show only their agent state. Ties go to the
 * smaller id so every reader picks the same session. Returns the ids that do
 * not carry their branch.
 */
export function sharedBranchSessions(members: readonly BranchMember[]): Set<string> {
  const carriers = new Map<string, BranchMember>();
  for (const member of members) {
    if (!member.branch) continue;
    const key = `${member.project}\u0000${member.branch}`;
    const held = carriers.get(key);
    const time = activeTime(member.activeAt);
    const heldTime = held ? activeTime(held.activeAt) : -Infinity;
    if (!held || time > heldTime || (time === heldTime && member.id < held.id)) carriers.set(key, member);
  }
  const carrying = new Set([...carriers.values()].map((member) => member.id));
  return new Set(members.filter((member) => member.branch && !carrying.has(member.id)).map((member) => member.id));
}
