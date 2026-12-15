import type { PinwheelState } from "@/components/ui/StatusPinwheel";
import type { ToolCall } from "@/lib/transcript";
import type { MachineConnectionState } from "@/types/machines";

/**
 * The three quiet states the status mark gained: follow-ups held in a tab (Queued), a machine whose link is lost
 * (Offline), and a slow step such as reading images (Processing). `label` is what the chat line and screen readers
 * say; `short` fits the sidebar row's meta slot.
 */
export type StatusSignal = { state: Extract<PinwheelState, "queued" | "offline" | "processing">; label: string; short: string };

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function queuedSignal(count: number): StatusSignal | null {
  if (count <= 0) return null;
  return { state: "queued", label: `${plural(count, "follow-up", "follow-ups")} queued`, short: `${count} queued` };
}

export function offlineSignal(state: MachineConnectionState["state"] | undefined): StatusSignal | null {
  if (state === "reconnecting") return { state: "offline", label: "Offline · reconnecting", short: "Offline" };
  if (state === "offline") return { state: "offline", label: "Offline", short: "Offline" };
  return null;
}

const IMAGE_PATH = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;

function callPath(call: ToolCall): string {
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const path = typeof input.file_path === "string" ? input.file_path : typeof input.path === "string" ? input.path : "";
  return path.trim();
}

/** Image reads still running in a turn. */
export function processingImages(calls: readonly ToolCall[]): number {
  return calls.filter((call) => !call.result && !call.abandoned && IMAGE_PATH.test(callPath(call))).length;
}

export function processingSignal(calls: readonly ToolCall[]): StatusSignal | null {
  const count = processingImages(calls);
  if (!count) return null;
  return { state: "processing", label: `Processing ${plural(count, "image", "images")}…`, short: plural(count, "image", "images") };
}

/**
 * The signal a sidebar row shows when its own status is calm: a lost machine first, then follow-ups waiting. A
 * working row keeps its working mark; its queue shows in the chat.
 */
export function rowSignal({ connection, queued = 0, working = false }: {
  connection?: MachineConnectionState["state"];
  queued?: number;
  working?: boolean;
}): StatusSignal | null {
  return offlineSignal(connection) ?? (working ? null : queuedSignal(queued));
}
