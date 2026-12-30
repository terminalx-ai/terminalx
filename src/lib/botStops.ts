import { useMemo, useSyncExternalStore } from "react";
import { actingBotOf } from "@/lib/botChats";
import { getCloudCatalog, subscribeCloudCatalog } from "@/lib/cloudCatalog";
import { getMachineConnections, machineConnection, subscribeMachineConnections } from "@/lib/machineConnections";
import { useCountdownNow } from "@/lib/statusTime";
import { runsOnPlace, type Bot, type BotRunsOn } from "@/types/bots";
import type { SessionEntry } from "@/types/session";

/**
 * Why a bot cannot work although nobody paused it: its agent stopped at a usage limit, or the computer it lives on
 * cannot be reached. Both are read from what the app keeps anyway (the sessions, the paired machines, the cloud VMs),
 * so a row says it without asking anyone.
 */
export type BotStop =
  | { kind: "limit"; resetsAt: number | null; sessionId: string; tabId: string }
  | { kind: "machine"; machineId: string; name: string; state: "offline" | "reconnecting" | "disconnected" | "accessRemoved" | "unpaired" }
  | { kind: "vm"; orgId: string; workspaceId: string; name: string; state: "suspended" | "archived" | "attention-required" | "destroyed" };

/** The usage limit a bot's agent stopped at: when it resets (null where the provider did not say), and the chat it was in. */
export type BotLimit = Omit<Extract<BotStop, { kind: "limit" }>, "kind">;

/**
 * The limit that keeps a bot from working, among `sessions` that work for it: of several, the one that resets last. None
 * while any of them is at work, since the agent then has room. Whether it has reset since is for whoever shows it. The
 * phone's twin is `usage_limit` in `src-tauri/src/bots/phone.rs`.
 */
export function usageLimitOf(sessions: readonly SessionEntry[]): BotLimit | null {
  let last: BotLimit | null = null;
  for (const session of sessions) {
    if (session.archived) continue;
    for (const tab of session.tabs) {
      if (tab.status === "in_progress") return null;
      if (!tab.usageLimit) continue;
      const resetsAt = tab.usageLimit.resetsAtMs ?? null;
      if (!last || (resetsAt ?? Infinity) > (last.resetsAt ?? Infinity)) last = { resetsAt, sessionId: session.id, tabId: tab.id };
    }
  }
  return last;
}

/** Why the computer `runsOn` names cannot be reached, if it cannot. A place that is still being read says nothing. */
export function placeStop(runsOn: BotRunsOn): Exclude<BotStop, { kind: "limit" }> | null {
  const place = runsOnPlace(runsOn);
  if (place.kind === "machine") {
    const machines = getMachineConnections();
    const { machine, state } = machineConnection(machines, place.machineId);
    const named = { kind: "machine", machineId: place.machineId, name: machine?.name ?? "The machine it lives on" } as const;
    if (!machine) return machines.ready && !machines.error ? { ...named, state: "unpaired" } : null;
    return state.state === "offline" || state.state === "reconnecting" || state.state === "disconnected" || state.state === "accessRemoved" ? { ...named, state: state.state } : null;
  }
  if (place.kind === "cloud") {
    const workspace = getCloudCatalog().orgs[place.orgId]?.workspaces.find((item) => item.workspace.id === place.workspaceId)?.workspace;
    const state = workspace?.deletedAt ? "destroyed" : workspace?.state;
    if (!workspace || !state || state === "ready" || state === "provisioning") return null;
    return { kind: "vm", orgId: place.orgId, workspaceId: place.workspaceId, name: workspace.name, state };
  }
  return null;
}

const subscribePlaces = (listener: () => void) => {
  const stops = [subscribeMachineConnections(listener), subscribeCloudCatalog(listener)];
  return () => stops.forEach((stop) => stop());
};

/** What stops `bot` now, its computer first: with that away, its limit matters less. A row is drawn again only when this changes. */
export function useBotStops(bot: Pick<Bot, "runsOn">, limit: BotLimit | null): BotStop[] {
  const place = useSyncExternalStore(subscribePlaces, () => JSON.stringify(placeStop(bot.runsOn)));
  const now = useCountdownNow([limit?.resetsAt ?? null]);
  const holds = !!limit && (limit.resetsAt === null || limit.resetsAt > now);
  return useMemo(() => {
    const away = JSON.parse(place) as Exclude<BotStop, { kind: "limit" }> | null;
    return [...(away ? [away] : []), ...(holds && limit ? [{ kind: "limit" as const, ...limit }] : [])];
  }, [place, holds, limit]);
}

/** The sessions that work for `botId`, its own chats and what they started. */
export const sessionsOfBot = (sessions: readonly SessionEntry[], botId: string) => sessions.filter((session) => actingBotOf(session) === botId);

/** "14:30", "Sat 14:30" on another day of the week to come, "11 Oct, 14:30" beyond that. */
export function resetClock(resetsAt: number, now = Date.now()): string {
  const at = new Date(resetsAt);
  const time = { hour: "numeric", minute: "2-digit" } as const;
  if (at.toDateString() === new Date(now).toDateString()) return at.toLocaleTimeString([], time);
  return at.toLocaleString([], resetsAt - now < 6 * 86_400_000 ? { weekday: "short", ...time } : { day: "numeric", month: "short", ...time });
}

const MACHINE_WORD = { offline: "Offline", reconnecting: "Offline, reconnecting", disconnected: "Disconnected", accessRemoved: "Access removed", unpaired: "No longer paired" } as const;
const VM_WORD = { suspended: "VM stopped", archived: "VM archived", "attention-required": "VM needs attention", destroyed: "VM deleted" } as const;

/** A stop in the few words a row has room for: the narrowest sidebar must still show when a limit resets. */
export function stopWord(stop: BotStop, now = Date.now()): string {
  if (stop.kind === "machine") return MACHINE_WORD[stop.state];
  if (stop.kind === "vm") return VM_WORD[stop.state];
  return stop.resetsAt === null ? "Usage limit reached" : `Limit until ${resetClock(stop.resetsAt, now)}`;
}

/** A stop as the Bot tab says it: what is wrong, and what that means for the bot. */
export function stopText(stop: BotStop, bot: string, now = Date.now()): { title: string; body: string } {
  if (stop.kind === "limit") {
    return {
      title: "Stopped by the usage limit",
      body: stop.resetsAt === null ? `The account ${bot}'s agent uses has no usage left. Its chat says what you can do until it resets.`
        : `The account ${bot}'s agent uses has no usage left until ${resetClock(stop.resetsAt, now)}. Its chat says what you can do before that.`,
    };
  }
  const lives = `${bot} lives there and cannot work until`;
  if (stop.kind === "vm") {
    switch (stop.state) {
      case "suspended": return { title: `${stop.name} is stopped`, body: `${lives} the VM is awake.` };
      case "archived": return { title: `${stop.name} is archived`, body: `${lives} the VM is restored.` };
      case "attention-required": return { title: `${stop.name} needs attention`, body: `${lives} the VM is well again.` };
      case "destroyed": return { title: `${stop.name} was deleted`, body: `${bot} lived there. Move it to another place in its settings.` };
    }
  }
  switch (stop.state) {
    case "offline": return { title: `${stop.name} is offline`, body: `${lives} it is back. TerminalX keeps trying to reach it.` };
    case "reconnecting": return { title: `Reconnecting to ${stop.name}`, body: `${lives} it is back.` };
    case "disconnected": return { title: `${stop.name} is disconnected`, body: `${lives} someone there lets this computer back.` };
    case "accessRemoved": return { title: `${stop.name} removed this computer's access`, body: `${lives} the two are paired again.` };
    case "unpaired": return { title: `${stop.name} is no longer paired`, body: `${lives} it is paired again, in Settings under Machines.` };
  }
}
