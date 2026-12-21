import { familyNow } from "@/lib/platform";
import type { BotPlace } from "@/types/bots";
import type { PlaceChoice } from "./useBotPlace";

export interface BotHostOption {
  key: string;
  label: string;
  kind: "local" | "machine" | "cloud";
  group: "ready" | "unavailable";
  place: Extract<BotPlace, { kind: "thisMac" | "machine" | "cloud" }>;
  /** Secondary status line (OS, asleep/waking, offline reason). */
  detail?: string;
  /** Non-empty when the host cannot accept a new bot right now. */
  unavailable?: string;
  /** Paired machine id for inline reconnect when offline. */
  machineId?: string;
}

export function localHostLabel(): string {
  const family = familyNow();
  if (family === "windows") return "Local Windows";
  if (family === "macos") return "Local Mac";
  return "Local Linux";
}

function localPlatformDetail(): string {
  const family = familyNow();
  if (family === "windows") return "This Windows PC";
  if (family === "macos") return "This Mac";
  return "This Linux machine";
}

/** Build ready-first host options from local computer, paired machines, and cloud workspaces. */
export function buildBotHostOptions(
  machineChoices: readonly PlaceChoice[],
  cloudChoices: readonly PlaceChoice[],
): BotHostOption[] {
  const ready: BotHostOption[] = [
    {
      key: "local",
      label: localHostLabel(),
      kind: "local",
      group: "ready",
      place: { kind: "thisMac" },
      detail: localPlatformDetail(),
    },
  ];
  const unavailable: BotHostOption[] = [];

  for (const machine of machineChoices) {
    if (machine.place.kind !== "machine") continue;
    const isBlocked = Boolean(machine.unavailable);
    const entry: BotHostOption = {
      key: machine.place.key,
      label: machine.name,
      kind: "machine",
      group: isBlocked ? "unavailable" : "ready",
      place: machine.place,
      detail: machine.unavailable ?? machine.note ?? "Paired machine",
      unavailable: machine.unavailable,
      machineId: machine.place.machineId,
    };
    if (isBlocked) unavailable.push(entry);
    else ready.push(entry);
  }

  for (const cloud of cloudChoices) {
    if (cloud.place.kind !== "cloud") continue;
    const isBlocked = Boolean(cloud.unavailable);
    const entry: BotHostOption = {
      key: cloud.place.key,
      label: cloud.name,
      kind: "cloud",
      group: isBlocked ? "unavailable" : "ready",
      place: cloud.place,
      detail: cloud.unavailable ?? cloud.note ?? "Cloud workspace",
      unavailable: cloud.unavailable,
    };
    if (isBlocked) unavailable.push(entry);
    else ready.push(entry);
  }

  return [...ready, ...unavailable];
}

export function filterBotHostOptions(options: readonly BotHostOption[], query: string): BotHostOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...options];
  return options.filter(
    (opt) =>
      opt.label.toLowerCase().includes(q) ||
      (opt.detail?.toLowerCase().includes(q) ?? false) ||
      opt.kind.toLowerCase().includes(q),
  );
}
