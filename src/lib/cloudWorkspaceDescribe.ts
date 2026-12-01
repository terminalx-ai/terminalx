import type { CloudWorkspaceListItem } from "@/lib/api";
import { resolveCloudAttention } from "@/lib/cloudAttention";
import { PHASES, phaseOf, runtimeNotPickedUp, settled } from "@/lib/cloudCreate";
import { archiving, deletion, isOpen } from "@/lib/cloudLifecycle";

export function archivingText(item: CloudWorkspaceListItem): string {
  return item.latestOperation?.errorCode === "runtime_checkpoint_pending"
    ? "Archiving: waiting for the runtime to save its conversations (up to a minute)…"
    : "Archiving…";
}

const STATE_TEXT: Record<string, string> = {
  provisioning: "Starting",
  ready: "Ready",
  suspended: "Stopped",
  archived: "Archived",
  "attention-required": "Needs attention",
  destroyed: "Deleted",
};

/**
 * The list's one line of state; the work branch has a line of its own. What
 * is happening to the workspace itself (deleting, archiving, stopping,
 * resuming, stopped, needing attention) comes first; the startup phase of its
 * first task only while it is otherwise ready or starting.
 */
export function describeWorkspace(item: CloudWorkspaceListItem, now = Date.now(), agentRan = false): string {
  const { state, launch } = item.workspace;
  const operation = item.latestOperation;
  // A delete that stopped says why on its own line below; the row keeps its state.
  if (deletion(item) === "running") return "Deleting…";
  if (archiving(item)) return archivingText(item);
  if (isOpen(operation) && operation?.action === "suspend") return "Stopping…";
  if (isOpen(operation) && operation?.action === "resume") return "Resuming…";
  const phase = phaseOf(item);
  const attention = resolveCloudAttention(item, { agentRan });
  if (attention) return `${state === "ready" && launch ? "The agent did not start" : "Needs attention"}: ${attention.message}`;
  if (state === "attention-required") return "Ready";
  if (state === "suspended" || state === "archived" || state === "destroyed") return STATE_TEXT[state];
  if (runtimeNotPickedUp(item, now) !== null) return "Ready · the runtime has not picked up the first task";
  if (state === "provisioning" || (launch && !settled(phase))) return PHASES.find((p) => p.id === phase)?.label ?? phase;
  return STATE_TEXT[state] ?? state;
}
