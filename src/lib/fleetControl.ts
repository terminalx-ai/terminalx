/**
 * Desktop Fleet Control Bridge (`fleet_control_request` -> `cloud_control_reply`).
 *
 * Bridges the detached Rust runtime's `ProductionHostRpcTransport` (used by
 * `FleetSwarmRelay` & `SwarmHost`) to the desktop window's authenticated
 * `WorkspaceRpcClient` connections for paired machines and Cloud VMs, mirroring
 * `machineControl.ts` and `cloudControl.ts`.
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
  void client
    .subscribeSession(
      sessionId,
      tabId,
      (rawEvent) => {
        const ev = rawEvent as { payload?: { type?: string; text?: string; status?: string; error?: string } } | null;
        const payload = ev?.payload;
        if (!payload || typeof payload !== "object") return;
        if (payload.type === "assistant_text" && typeof payload.text === "string" && payload.text.trim()) {
          lastSummary = payload.text.trim().slice(0, 400);
        } else if (payload.type === "turn_finished") {
          const failed = payload.status === "error";
          void invoke("swarm_remote_turn_completed", {
            sessionId,
            tabId,
            summary: lastSummary || null,
            failed,
            error: failed && typeof payload.error === "string" ? payload.error : null,
          }).catch(() => undefined);
        }
      },
      {
        onStatus: (change) => {
          if (change.status === "idle" || change.status === "completed") {
            void invoke("swarm_remote_turn_completed", {
              sessionId,
              tabId,
              summary: lastSummary || null,
              failed: false,
              error: null,
            }).catch(() => undefined);
          }
        },
      },
    )
    .then((detach) => {
      activeTabSubscriptions.set(key, detach);
    })
    .catch(() => undefined);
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

  const { client } = resolveTargetClient(targetToken);

  if (method === "lifecycle.resources") {
    const res = await runtimeResources(client);
    return res ?? {};
  }

  if (method === "session.create") {
    const created = await client.createAgentTab({
      agent: String(rpcParams.agent ?? "claude"),
      ...(typeof rpcParams.model === "string" && rpcParams.model ? { model: rpcParams.model } : {}),
      ...(typeof rpcParams.effort === "string" && rpcParams.effort ? { effort: rpcParams.effort } : {}),
      ...(typeof rpcParams.title === "string" && rpcParams.title ? { title: rpcParams.title } : {}),
      ...(typeof rpcParams.prompt === "string" && rpcParams.prompt ? { prompt: rpcParams.prompt } : {}),
      useWorktree: Boolean(rpcParams.useWorktree),
      ...(typeof rpcParams.projectId === "string" && rpcParams.projectId ? { projectId: rpcParams.projectId } : {}),
      ...(typeof rpcParams.baseRef === "string" && rpcParams.baseRef ? { baseRef: rpcParams.baseRef } : {}),
      ...(typeof rpcParams.cwd === "string" && rpcParams.cwd ? { cwd: rpcParams.cwd } : {}),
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

  if (method === "session.send") {
    const sessionId = String(rpcParams.sessionId ?? "");
    const tabId = String(rpcParams.tabId ?? "");
    const text = String(rpcParams.text ?? rpcParams.prompt ?? "");
    const requestId = `fleet-${crypto.randomUUID().replace(/-/g, "")}`;
    return client.mutate("session.send", { sessionId, tabId, text }, requestId);
  }

  if (method === "session.close") {
    const sessionId = String(rpcParams.sessionId ?? "");
    const tabId = typeof rpcParams.tabId === "string" ? rpcParams.tabId : undefined;
    const key = tabId ? `${targetToken}\0${sessionId}\0${tabId}` : null;
    if (key) {
      activeTabSubscriptions.get(key)?.();
      activeTabSubscriptions.delete(key);
    }
    return client.closeAgentTab(sessionId, tabId, Boolean(rpcParams.remove));
  }

  if (method === "session.get") {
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
          cores: c.cores ?? null,
          cpuUsage: c.cpuUsage ?? null,
          memTotalBytes: c.memTotalBytes ?? null,
          memAvailableBytes: c.memAvailableBytes ?? null,
          activeTurns: c.activeTurns,
          availableAgents: c.availableAgents,
          observedAtMs: c.observedAtMs ?? null,
          weight: c.weight ?? 1.0,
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
          invoke("cloud_control_reply", { id, result }).catch(() => undefined),
        );
      });
    } catch {
      /* outside a webview */
    }
  })());
}
