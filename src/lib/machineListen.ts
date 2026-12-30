import { useCallback, useEffect, useState } from "react";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { errorMessage } from "@/lib/api";
import type { MachineListen, MachineListenStatus, MachineRunsAs } from "@/types/machines";

/**
 * Where a machine listens and who its runtime runs as (PRO-487): the words
 * Settings → Machines and a machine's page share, and the reading a page
 * takes from `machine.describe`.
 */
export const LISTEN_CHOICES: readonly { value: MachineListen; label: string; exposes: string }[] = [
  { value: "relay", label: "Relay only", exposes: "No port is opened. Computers and phones reach it through the TerminalX relay, end-to-end encrypted." },
  { value: "tailscale", label: "Tailscale", exposes: "TCP 6768 on its Tailscale address only." },
  { value: "lan", label: "Local network", exposes: "TCP 6768 on its private network and Tailscale addresses." },
  { value: "all", label: "All interfaces", exposes: "TCP 6768 on every address it has, public ones included." },
];

export const LOOPBACK_LISTEN_CHOICE: { value: MachineListen; label: string; exposes: string } = {
  value: "loopback",
  label: "Loopback (SSH tunnel)",
  exposes: "Zero public ports: TCP 6768 binds 127.0.0.1 only, reached over an SSH tunnel or the TerminalX relay.",
};

/** All listen choices including `loopback`, used on remote machine hosting pages. */
export const REMOTE_LISTEN_CHOICES: readonly { value: MachineListen; label: string; exposes: string }[] = [
  LISTEN_CHOICES[0],
  LOOPBACK_LISTEN_CHOICE,
  ...LISTEN_CHOICES.slice(1),
];

export function listenChoice(value: MachineListen) {
  return REMOTE_LISTEN_CHOICES.find((choice) => choice.value === value) ?? LISTEN_CHOICES[0];
}

/** "Listening on 192.168.1.20:6768 and 100.93.49.78:6768", "Listening on every interface, port 6768", "No port is open". */
export function listeningText(status: MachineListenStatus): string {
  if (!status.addresses.length) return status.choice === "relay" ? "No port is open." : "No port is open: it has no address of that kind right now.";
  const every = status.addresses.find((address) => address.startsWith("0.0.0.0:"));
  if (every) return `Listening on every interface, port ${every.slice(every.lastIndexOf(":") + 1)}.`;
  const list = status.addresses.length === 1 ? status.addresses[0] : `${status.addresses.slice(0, -1).join(", ")} and ${status.addresses[status.addresses.length - 1]}`;
  return `Listening on ${list}.`;
}

/** Who is answered from public addresses, said beside the choice. */
export function publicCallersText(status: MachineListenStatus): string {
  if (status.allowPublic) return "Callers from public addresses are answered.";
  if (status.choice === "all") return "Callers from public addresses are refused.";
  return "";
}

/** "Runs as dev", "Runs as root". */
export function runsAsText(runsAs: MachineRunsAs): string {
  return `Runs as ${runsAs.user}`;
}

/** What that user's sudo means for everything acting through the runtime; null when there is nothing to say (root says it itself). */
export function sudoText(runsAs: MachineRunsAs): string | null {
  if (runsAs.root) return null;
  if (runsAs.passwordlessSudo === true) return "Passwordless sudo: paired computers and agents can become root.";
  if (runsAs.passwordlessSudo === false) return "No passwordless sudo.";
  return null;
}

export const ROOT_WARNING = "Every paired computer and every agent on it acts as root.";

/** Shell snippet to create a non-root user with the current root SSH keys and systemd lingering. */
export const CREATE_NON_ROOT_USER_COMMAND =
  "useradd -m -s /bin/bash dev && mkdir -p /home/dev/.ssh && cp ~/.ssh/authorized_keys /home/dev/.ssh/ && chown -R dev:dev /home/dev/.ssh && chmod 700 /home/dev/.ssh && chmod 600 /home/dev/.ssh/authorized_keys && loginctl enable-linger dev";

/** Opt-in `~/.claude/settings.json` snippet for disposable sandboxes only (TerminalX never sets this). */
export const SANDBOX_CLAUDE_SETTINGS_SNIPPET = '{"env":{"IS_SANDBOX":"1"}}';

/** Plain-word summary of what Claude Code does when a server runs as root. */
export function claudeRootSummary(fallback?: MachineRunsAs["claudeRootFallback"]): string {
  if (fallback === "manual") {
    return "Claude Code won’t use Full access as root (it asks before actions because Auto mode is disabled in Claude settings). Connect as a non-root user for Full access.";
  }
  return "Claude Code won’t use Full access as root (it falls back to Auto mode). Connect as a non-root user for Full access.";
}

/**
 * Hint shown beside Full access in the Claude permission picker when targeting
 * a server that runs as root without an owner-declared sandbox.
 */
export function claudeRootModeHint(runsAs: MachineRunsAs | null | undefined, harness: string | null | undefined): string | null {
  if (harness !== "claude" || !runsAs?.root || runsAs.claudeRootFallback === "allowed") return null;
  if (runsAs.claudeRootFallback === "manual") {
    return "Runs as Ask every time while this server runs as root (Auto is disabled in Claude settings).";
  }
  return "Runs in Auto mode while this server runs as root.";
}

export interface MachineHostingState {
  listen: MachineListenStatus | null;
  runsAs: MachineRunsAs | null;
  /** Read at least once. */
  ready: boolean;
  busy: boolean;
  error: string | null;
}

const NONE: MachineHostingState = { listen: null, runsAs: null, ready: false, busy: false, error: null };

function listenStatus(value: unknown): MachineListenStatus | null {
  if (!value || typeof value !== "object") return null;
  const status = value as Partial<MachineListenStatus>;
  if (!REMOTE_LISTEN_CHOICES.some((choice) => choice.value === status.choice) || !Array.isArray(status.addresses)) return null;
  return {
    choice: status.choice as MachineListen,
    chosen: status.chosen !== false,
    addresses: status.addresses.filter((address): address is string => typeof address === "string"),
    allowPublic: status.allowPublic === true,
    askPublic: status.askPublic === true,
    refusedPublicAt: typeof status.refusedPublicAt === "number" ? status.refusedPublicAt : null,
  };
}

function claudeRootFallback(value: unknown): MachineRunsAs["claudeRootFallback"] {
  return value === "auto" || value === "manual" || value === "allowed" ? value : undefined;
}

function runsAs(value: unknown): MachineRunsAs | null {
  if (!value || typeof value !== "object") return null;
  const who = value as Partial<MachineRunsAs>;
  if (typeof who.user !== "string" || !who.user) return null;
  const fallback = claudeRootFallback(who.claudeRootFallback);
  return {
    user: who.user,
    root: who.root === true,
    passwordlessSudo: typeof who.passwordlessSudo === "boolean" ? who.passwordlessSudo : null,
    ...(fallback !== undefined ? { claudeRootFallback: fallback } : {}),
  };
}

/**
 * A paired machine's hosting, read from `machine.describe` when its page
 * opens and after each change. `setListen` asks the machine to listen
 * elsewhere (`machine.setListen`, `machine/9`, a manager); its answer is the
 * new state.
 */
export function useMachineHosting(client: WorkspaceRpcClient | null, connected: boolean): MachineHostingState & { setListen: (listen: MachineListen, allowPublic: boolean) => Promise<void> } {
  const [state, setState] = useState<MachineHostingState>(NONE);
  useEffect(() => {
    setState(NONE);
  }, [client]);
  useEffect(() => {
    if (!client || !connected) return;
    let live = true;
    void (async () => {
      try {
        const described = await client.call<{ listen?: unknown; runsAs?: unknown }>("machine.describe");
        if (live) setState((now) => ({ ...now, listen: listenStatus(described.listen), runsAs: runsAs(described.runsAs), ready: true, error: null }));
      } catch (error) {
        if (live) setState((now) => ({ ...now, ready: true, error: errorMessage(error) }));
      }
    })();
    return () => {
      live = false;
    };
  }, [client, connected]);
  const setListen = useCallback(
    async (listen: MachineListen, allowPublic: boolean) => {
      if (!client) return;
      setState((now) => ({ ...now, busy: true, error: null }));
      try {
        const answered = listenStatus((await client.call<{ listen?: unknown }>("machine.setListen", { listen, allowPublic })).listen);
        setState((now) => ({ ...now, listen: answered ?? now.listen, busy: false }));
      } catch (error) {
        setState((now) => ({ ...now, busy: false, error: errorMessage(error) }));
      }
    },
    [client],
  );
  return { ...state, setListen };
}
