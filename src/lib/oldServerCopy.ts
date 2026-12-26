import { useSyncExternalStore } from "react";
import type { RuntimeSession, WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { errorMessage } from "@/lib/api";
import { ThisComputer } from "@/lib/platform";
import { bringServerUp, lookAtServer, type DeployRemoteServeResult, type ServerBroughtUp, type ServerLooked, type ServerWay } from "@/lib/sshFleet";
import type { PairedMachine, SshMachineTransport } from "@/types/machines";

/**
 * A server that this app set up before it installed properly (#2149): the
 * program lies in `bin/`, no service starts it, and it cannot update itself.
 * It is brought to the newest version over SSH. First in a way that ends
 * nothing: it goes on as the new version, agents and terminals with it. Only
 * a copy that cannot do that is stopped, after a yes that names what ends.
 */

export type OldCopy =
  | { phase: "unknown" }
  | { phase: "looking" }
  | { phase: "looked"; looked: ServerLooked }
  | { phase: "working"; version: string; stops: boolean }
  /** It could not go on as the new version with what runs there now: that has to end first, by itself or after a yes. */
  | { phase: "waits"; looked: ServerLooked; version: string }
  | { phase: "ended"; text: string; good: boolean };

const UNKNOWN: OldCopy = { phase: "unknown" };
let copies: Record<string, OldCopy> = {};
const listeners = new Set<() => void>();

function set(machineId: string, copy: OldCopy) {
  copies = { ...copies, [machineId]: copy };
  for (const listener of [...listeners]) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function getOldCopy(machineId: string): OldCopy {
  return copies[machineId] ?? UNKNOWN;
}

export function useOldCopy(machineId: string): OldCopy {
  return useSyncExternalStore(
    subscribe,
    () => getOldCopy(machineId),
    () => getOldCopy(machineId),
  );
}

/** Whether Connect found a copy running that this app put there over SSH before it installed properly. */
export function isOldCopy(found: Pick<DeployRemoteServeResult, "status" | "binaryPath"> | null | undefined): boolean {
  return found?.status === "adopted" && /\/\.terminalx\/bin\/terminalx-serve-[^/]+$/.test(found.binaryPath);
}

const serverOf = (ssh: SshMachineTransport) => ({ target: ssh.target, sshPort: ssh.sshPort ?? null, identityFile: ssh.identityFile ?? null, configPath: ssh.configPath ?? null });

/** Whether `looked` already has the newest version installed as `current`, waiting for the running copy to hand over or end. */
export function isWaitingForNewest(looked: ServerLooked): boolean {
  return (
    (looked.way.way === "restartNeeded" || looked.way.way === "handOver") &&
    !!looked.newest &&
    looked.look.copies.some((copy) => copy.current && copy.version === looked.newest)
  );
}

/** Look at the server once; nothing is changed there. Again only when `again` is asked for. */
export async function lookForOldCopy(machine: PairedMachine, again = false): Promise<void> {
  const { machineId, name, ssh } = machine;
  const now = getOldCopy(machineId);
  if (!ssh || now.phase === "looking" || now.phase === "working" || (now.phase !== "unknown" && !again)) return;
  set(machineId, { phase: "looking" });
  try {
    const looked = await lookAtServer(serverOf(ssh));
    set(machineId, isWaitingForNewest(looked) ? { phase: "waits", looked, version: looked.newest! } : { phase: "looked", looked });
  } catch (error) {
    set(machineId, { phase: "ended", good: false, text: `${ThisComputer} could not look at ${name}: ${errorMessage(error)}` });
  }
}

/** Bring the copy that `looked` saw to the newest version. `stops` ends what runs there: whoever sets it has a yes for that. */
export async function bringUpOldCopy(machine: PairedMachine, looked: ServerLooked, stops: boolean): Promise<void> {
  const { machineId, name, ssh } = machine;
  const { way } = looked;
  if (!ssh || getOldCopy(machineId).phase === "working" || (way.way !== "restartNeeded" && way.way !== "handOver")) return;
  set(machineId, { phase: "working", version: looked.newest ?? "", stops });
  try {
    const ended = await bringServerUp(serverOf(ssh), stops ? way.pid : null);
    if (ended.ended === "waits" && !stops) return set(machineId, { phase: "waits", looked, version: ended.version });
    set(machineId, { phase: "ended", good: ended.ended === "done", text: endedText(name, ended) });
  } catch (error) {
    set(machineId, { phase: "ended", good: false, text: `${ThisComputer} could not bring ${name} up to date: ${errorMessage(error)}` });
  }
}

/** What stands in the way, or that nothing is to be done; null where the old copy can be replaced. */
export function wayText(name: string, way: ServerWay, noVersion: string | null = null): string | null {
  switch (way.way) {
    case "restartNeeded":
    case "handOver":
      return null;
    case "nothing":
      return `${name} runs the newest version for servers.`;
    case "setUp":
      return `TerminalX does not run on ${name} at the moment. Connect to it again to start it.`;
    case "refused":
      break;
  }
  switch (way.reason) {
    case "system":
      return `There is no TerminalX for the system on ${name}.`;
    case "noVersion":
      return noVersion && !noVersion.startsWith("there is no signed TerminalX")
        ? `${ThisComputer} could not look up the newest version for servers: ${noVersion}`
        : "There is no version for servers yet that this app installs. Nothing was changed.";
    case "noService":
      return `TerminalX on ${name} can only be replaced by a service, and none can be set up for this user there. Nothing was changed.`;
    case "portTaken":
      return `Another program on ${name} holds TerminalX's port. Nothing was changed.`;
    case "olderThanThere":
      return `${name} has run TerminalX ${way.there}, and the newest version for servers this app knows is ${way.newest}. Nothing was changed.`;
    case "noRoom":
      return `There is too little room on ${name}: ${Math.round(way.freeKb / 1024)} MB are free, and it takes 1 GB. Nothing was changed.`;
    case "somebodyElses":
      return `TerminalX on ${name} was not set up by this app: it runs from ${way.path}. Update it the way it was installed.`;
  }
}

/** How it ended, and what runs on the server now. */
export function endedText(name: string, ended: ServerBroughtUp): string {
  switch (ended.ended) {
    case "done":
      return `${name} runs TerminalX ${ended.version} now, and it is back by itself after a restart.`;
    case "waits":
      return `TerminalX ${ended.version} is installed on ${name}. The earlier one still runs and makes way when the work there has ended.`;
    case "notDone":
      return wayText(name, ended.way) ?? `Something else runs on ${name} than a moment ago. Nothing was changed; please look again.`;
    case "failed":
      break;
  }
  if (ended.why === "does_not_run_here") return `The new version does not run on ${name}. Nothing was changed there: TerminalX goes on as before.`;
  if (ended.why === "nothing_runs") return `TerminalX does not run on ${name} at the moment. Connect to it again to start it.`;
  const why = `(${ended.why})`;
  switch (ended.left) {
    case "unchanged":
      return `It did not work ${why}. Nothing was stopped: TerminalX on ${name} goes on as before.`;
    case "back":
      return `The new version did not come up ${why}. The earlier one runs again on ${name}, with its chats. What was at work there has ended.`;
    case "stopping":
      return `The earlier version on ${name} was told to stop and has not ended yet ${why}. Look again in a minute.`;
    case "nothingRuns":
      return `It did not work ${why}, and TerminalX does not run on ${name} now. Its chats are still there. Connect to it again to start it.`;
    case "unknown":
      return `The connection ended before ${name} said how it went ${why}. Look again.`;
  }
}

/** What ends when the old copy is stopped, by name, and who else is connected and loses it for that time. */
export interface WorkThere {
  /** Chats that work, or wait for somebody. */
  chats: string[];
  /** Open terminals that are no agent's own. */
  terminals: string[];
  /** Other computers connected now. */
  others: { id: string; label: string }[];
}

/** The chats that work or wait for somebody: they end with the old copy, whatever a hand-over could have carried. */
export function chatsAtWork(sessions: readonly RuntimeSession[]): string[] {
  return sessions
    .filter((session) => !session.archived && session.tabs.some((tab) => tab.status === "in_progress" || tab.status === "waiting"))
    .map((session) => session.title.trim() || "A chat without a title");
}

/** What runs on the server now; null when it did not answer all of it: then nothing is said to be quiet. */
export async function workThereNow(client: WorkspaceRpcClient | null): Promise<WorkThere | null> {
  if (!client) return null;
  try {
    const [sessions, listed, status] = await Promise.all([client.listSessions(), client.listPtys(), client.machineUpdateStatus()]);
    return {
      chats: chatsAtWork(sessions),
      terminals: listed.terminals.filter((terminal) => !terminal.exited && !terminal.tabId).map((terminal) => `Terminal ${terminal.number} in ${terminal.cwd}`),
      others: status.otherComputers,
    };
  } catch {
    return null;
  }
}

/** Whether `now` holds something `named` did not. */
export function hasMore(now: WorkThere, named: WorkThere | null): boolean {
  if (!named) return true;
  const more = (all: string[], known: string[]) => all.some((one) => all.filter((other) => other === one).length > known.filter((other) => other === one).length);
  return more(now.chats, named.chats) || more(now.terminals, named.terminals) || now.others.some((other) => !named.others.some((known) => known.id === other.id));
}

const NOT_NOW = "terminalx.oldServerCopy.notNow";

function saidNotNow(): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(NOT_NOW) ?? "[]");
    return Array.isArray(kept) ? kept.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

/** "Not now" for this server: it is not asked about again by itself. Its page still offers it. */
export function isNotNow(machineId: string): boolean {
  return saidNotNow().includes(machineId);
}

export function sayNotNow(machineId: string): void {
  try {
    localStorage.setItem(NOT_NOW, JSON.stringify([...new Set([...saidNotNow(), machineId])].slice(-200)));
  } catch {
    // Without storage it is asked again after a restart of the app.
  }
}

/** For tests. */
export function resetOldCopiesForTests() {
  copies = {};
  listeners.clear();
}
