/**
 * Desktop Fleet Control Bridge (`fleet_control_request` -> `fleet_control_reply`).
 *
 * Bridges the detached Rust runtime's `ProductionHostRpcTransport` (used by
 * `FleetSwarmRelay` & `SwarmHost`) to the desktop window's authenticated
 * `WorkspaceRpcClient` connections for paired machines and Cloud VMs.
 */

import { listen } from "@tauri-apps/api/event";
import type { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { runtimeResources } from "@terminalx/portable/workspaceGit";
import { invoke } from "@/lib/api";
import { connectedCloudClient } from "@/lib/cloudConnections";
import { buildClientFallbackPreview } from "@/lib/fleetPlacement";
import { getMachineConnections } from "@/lib/machineConnections";
import { cloudWorkspaceKey } from "@/types/target";

export const FLEET_CONTROL_REQUEST_EVENT = "fleet_control_request";

type Params = Record<string, unknown>;

interface FleetControlRequest {
  id: string;
  action: string;
  params?: Params;
}

const activeTabSubscriptions = new Map<string, () => void>();

function resolveTargetClient(targetToken: string): {
  client: WorkspaceRpcClient;
  kind: "machine" | "cloud";
} {
  const trimmed = targetToken.trim();
  const machineStore = getMachineConnections();

  if (trimmed.startsWith("machine:") || trimmed.startsWith("ssh:")) {
    const hostId = trimmed.replace(/^(?:machine|ssh):/, "");
    const direct = machineStore.connections[hostId]?.client;
    if (direct && direct.connection.state === "connected") {
      return { client: direct, kind: "machine" };
    }
    const matched = machineStore.machines.find(
      (m) =>
        m.machineId === hostId ||
        m.name.toLowerCase() === hostId.toLowerCase(),
    );
    if (matched) {
      const conn = machineStore.connections[matched.machineId]?.client;
      if (conn && conn.connection.state === "connected") {
        return { client: conn, kind: "machine" };
      }
    }
    throw new Error(`Target host '${trimmed}' is not connected.`);
  }

  if (trimmed.startsWith("cloud:")) {
    const rest = trimmed.slice("cloud:".length);
    const [orgId, workspaceId] = rest.split(":");
    if (orgId && workspaceId) {
      const client = connectedCloudClient(cloudWorkspaceKey(orgId, workspaceId));
      if (client && client.connection.state === "connected") {
        return { client, kind: "cloud" };
      }
    }
    throw new Error(`Target Cloud VM '${trimmed}' is not connected.`);
  }

  throw new Error(`Unsupported remote fleet target '${trimmed}'.`);
}

function attachRemoteTurnCompletionRelay(
  client: WorkspaceRpcClient,
  targetToken: string,
  sessionId: string,
  tabId: string,
): void {
  const key = `${targetToken}\0${sessionId}\0${tabId}`;
  activeTabSubscriptions.get(key)?.();
  let lastSummary = "";
  const relayedTurnSeqs = new Set<number>();

  void client
    .subscribeSession(sessionId, tabId, (rawEvent) => {
      const ev = rawEvent as {
        seq?: number;
        payload?: {
          type?: string;
          text?: string;
          status?: string;
          detail?: string;
          error?: string;
        };
      } | null;
      const payload = ev?.payload;
      if (!payload || typeof payload !== "object") return;
      if (payload.type === "assistant_text" && typeof payload.text === "string" && payload.text.trim()) {
        lastSummary = payload.text.trim().slice(0, 400);
        return;
      }
      if (payload.type === "error" && typeof payload.text === "string" && payload.text.trim()) {
        lastSummary = payload.text.trim().slice(0, 400);
        return;
      }
      if (payload.type === "turn_completed") {
        const seq = typeof ev?.seq === "number" ? ev.seq : -1;
        if (seq >= 0) {
          if (relayedTurnSeqs.has(seq)) return;
          relayedTurnSeqs.add(seq);
        }
        const status = typeof payload.status === "string" ? payload.status : "ok";
        const failed = status !== "ok";
        const detail =
          typeof payload.detail === "string" && payload.detail.trim()
            ? payload.detail.trim()
            : typeof payload.error === "string" && payload.error.trim()
              ? payload.error.trim()
              : failed
                ? `Remote turn ended with status '${status}'.`
                : null;
        void invoke("swarm_remote_turn_completed", {
          sessionId,
          tabId,
          summary: lastSummary || null,
          failed,
          error: detail,
        }).catch(() => undefined);
      }
    })
    .then((detach) => {
      activeTabSubscriptions.set(key, detach);
    })
    .catch(() => undefined);
}

async function resolveMachineProjectId(
  client: WorkspaceRpcClient,
  rpcParams: Params,
): Promise<string | undefined> {
  const explicitId =
    typeof rpcParams.projectId === "string" && rpcParams.projectId.trim()
      ? rpcParams.projectId.trim()
      : undefined;
  if (explicitId) return explicitId;

  const projectHint =
    typeof rpcParams.project === "string" && rpcParams.project.trim()
      ? rpcParams.project.trim()
      : undefined;
  const cwdHint =
    typeof rpcParams.cwd === "string" && rpcParams.cwd.trim()
      ? rpcParams.cwd.trim()
      : undefined;

  if (typeof client.machineProjects === "function") {
    const projects = await client.machineProjects().catch(() => []);
    if (projectHint) {
      const matched = projects.find(
        (p) =>
          p.projectId === projectHint ||
          p.name.toLowerCase() === projectHint.toLowerCase() ||
          p.path === projectHint,
      );
      if (matched) return matched.projectId;
      throw new Error(`Requested project '${projectHint}' was not found on this machine.`);
    }
    if (cwdHint) {
      const matched = projects.find((p) => cwdHint === p.path || cwdHint.startsWith(`${p.path}/`));
      if (matched) return matched.projectId;
    }
    if (projects.length === 1) {
      return projects[0]!.projectId;
    }
  }
  return undefined;
}

async function handleFleetRpc(params: Params): Promise<unknown> {
  const targetToken = typeof params.targetToken === "string" ? params.targetToken : "";
  const method = typeof params.method === "string" ? params.method : "";
  const rpcParams =
    params.params && typeof params.params === "object"
      ? (params.params as Params)
      : {};
  if (!targetToken || !method) {
    throw new Error("targetToken and method are required for fleet RPC.");
  }

  const { client, kind } = resolveTargetClient(targetToken);

  if (method === "lifecycle.resources") {
    const res = await runtimeResources(client);
    return res ?? {};
  }

  if (
    method === "machine.sessions.create" ||
    method === "cloud.sessions.create" ||
    method === "session.create"
  ) {
    const projectId = kind === "machine" ? await resolveMachineProjectId(client, rpcParams) : undefined;
    const workspaceMode = typeof rpcParams.workspaceMode === "string" ? rpcParams.workspaceMode : "";
    const useWorktree =
      typeof rpcParams.useWorktree === "boolean"
        ? rpcParams.useWorktree
        : workspaceMode === "branch";
    const title =
      typeof rpcParams.title === "string" && rpcParams.title.trim()
        ? rpcParams.title.trim()
        : typeof rpcParams.workerName === "string" && rpcParams.workerName.trim()
          ? `@${rpcParams.workerName.trim()}`
          : undefined;
    const created = await client.createAgentTab({
      agent: String(rpcParams.agent ?? "claude"),
      ...(typeof rpcParams.model === "string" && rpcParams.model ? { model: rpcParams.model } : {}),
      ...(typeof rpcParams.effort === "string" && rpcParams.effort ? { effort: rpcParams.effort } : {}),
      ...(title ? { title } : {}),
      ...(typeof rpcParams.prompt === "string" && rpcParams.prompt ? { prompt: rpcParams.prompt } : {}),
      useWorktree,
      ...(projectId ? { projectId } : {}),
      ...(typeof rpcParams.baseRef === "string" && rpcParams.baseRef ? { baseRef: rpcParams.baseRef } : {}),
      ...(typeof rpcParams.cwd === "string" && rpcParams.cwd && client.hasCapability("session-cwd/1")
        ? { cwd: rpcParams.cwd }
        : {}),
    });
    if (created.startError) {
      throw new Error(String(created.startError));
    }
    if (created.sessionId && created.tabId) {
      attachRemoteTurnCompletionRelay(client, targetToken, created.sessionId, created.tabId);
    }
    return {
      sessionId: created.sessionId,
      tabId: created.tabId,
      worktreePath: (created.session as { cwd?: string } | undefined)?.cwd ?? null,
    };
  }

  if (method === "machine.send" || method === "cloud.send" || method === "session.send") {
    const sessionId = String(rpcParams.sessionId ?? "");
    const tabId = String(rpcParams.tabId ?? "");
    const text = String(rpcParams.prompt ?? rpcParams.text ?? "");
    const requestId = `fleet-${crypto.randomUUID().replace(/-/g, "")}`;
    // A swarm's message to its member there, never a person's own.
    return client.mutate("session.send", { sessionId, tabId, text, fromAgent: true }, requestId);
  }

  if (method === "machine.stop" || method === "cloud.stop" || method === "session.close") {
    const sessionId = String(rpcParams.sessionId ?? "");
    const tabId = typeof rpcParams.tabId === "string" ? rpcParams.tabId : undefined;
    const key = tabId ? `${targetToken}\0${sessionId}\0${tabId}` : null;
    if (key) {
      activeTabSubscriptions.get(key)?.();
      activeTabSubscriptions.delete(key);
    }
    return client.closeAgentTab(sessionId, tabId, Boolean(rpcParams.remove));
  }

  if (method === "session.configure") {
    const sessionId = String(rpcParams.sessionId ?? "");
    const tabId = String(rpcParams.tabId ?? "");
    return client.configureAgentTab({
      sessionId,
      tabId,
      ...(typeof rpcParams.model === "string" && rpcParams.model ? { model: rpcParams.model } : {}),
      ...(typeof rpcParams.effort === "string" && rpcParams.effort ? { effort: rpcParams.effort } : {}),
    });
  }

  if (method === "machine.tabs.status" || method === "cloud.tabs.status" || method === "session.get") {
    const sessionId = String(rpcParams.sessionId ?? "");
    const tabId = String(rpcParams.tabId ?? "");
    const tabs = await client.listAgentTabs();
    const matched = tabs.find((t) => t.sessionId === sessionId && t.tabId === tabId);
    const busy = matched ? matched.status === "in_progress" : false;
    return {
      sessionId,
      tabId,
      busy,
      status: matched?.status ?? "idle",
    };
  }

  throw new Error(`Unsupported fleet RPC method '${method}'.`);
}

export async function answerFleetControl(
  action: string,
  params: Params = {},
): Promise<{ ok: true; result: unknown } | { ok: false; error: { code: string; message: string; recovery: null } }> {
  try {
    if (action === "candidates") {
      const preview = await buildClientFallbackPreview({ excludeTargets: ["local"] });
      const remoteCandidates = preview.candidates
        .filter((c) => c.kind !== "local")
        .map((c) => ({
          hostId: c.hostId,
          targetToken: c.targetToken,
          kind: c.kind,
          label: c.label,
          online: c.online,
          route: c.route,
          ...(typeof c.cores === "number" ? { cores: c.cores } : {}),
          ...(typeof c.cpuUsage === "number" ? { cpuUsage: c.cpuUsage } : {}),
          ...(typeof c.memTotalBytes === "number" ? { memTotalBytes: c.memTotalBytes } : {}),
          ...(typeof c.memAvailableBytes === "number" ? { memAvailableBytes: c.memAvailableBytes } : {}),
          activeTurns: c.activeTurns,
          availableAgents: c.availableAgents,
          ...(typeof c.observedAtMs === "number" ? { observedAtMs: c.observedAtMs } : {}),
          weight: typeof c.weight === "number" ? c.weight : 1.0,
        }));
      return { ok: true, result: remoteCandidates };
    }
    if (action === "rpc") {
      return { ok: true, result: await handleFleetRpc(params) };
    }
    return {
      ok: false,
      error: { code: "fleet_unsupported", message: `Unknown fleet control action '${action}'.`, recovery: null },
    };
  } catch (raw) {
    return {
      ok: false,
      error: {
        code: "fleet_error",
        message: raw instanceof Error && raw.message ? raw.message : String(raw),
        recovery: null,
      },
    };
  }
}

let booted: Promise<void> | null = null;
export function bootFleetControl(): Promise<void> {
  return (booted ??= (async () => {
    try {
      await listen<FleetControlRequest>(FLEET_CONTROL_REQUEST_EVENT, (event) => {
        const { id, action, params } = event.payload;
        void answerFleetControl(action, params ?? {}).then((result) =>
          invoke("fleet_control_reply", { id, result }).catch(() => undefined),
        );
      });
    } catch {
      /* outside a webview */
    }
  })());
}
