import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const waitFor = <T>(cb: () => T | Promise<T>, opts?: { timeout?: number; interval?: number }) => vi.waitFor(cb, { interval: 1, ...opts });
import { WorkspaceRpcClient, type WorkspaceConnectionState } from "@terminalx/portable/workspace";
import { CloudApiError } from "./api";
import { NOW, pairingCode, relayHostId, Runtime } from "./fake-runtime";
import { cloudCapabilities, CloudWorkspaceLink, MAX_ATTEMPTS, MAX_WAITS, PHONE_CAPABILITIES, STABLE_AFTER_MS, type CloudLinkOptions } from "./link";

// The real link against a runtime that speaks the real handshake and frames
// (as `relay-client.test.ts` does for a paired Mac): nothing of the encrypted
// session is mocked.

const ticket = (runtimeGeneration = 3) => ({ v: 1 as const, token: "attach-jwt", expiresAt: NOW + 60_000, runtimeGeneration, protocol: "terminalx-workspace-rpc/1" as const });
const ready = (fields: Record<string, unknown> = {}) => ({ id: "a1", workspaceId: "ws-1", state: "ready" as const, authority: "participate" as const, expiresAt: NOW + 600_000, pairingCode: pairingCode(), attachTicket: ticket(), ...fields });

function harness(listed: string | null = "ready", clock: { now?: () => number; serverNow?: () => number } = { now: () => NOW }, log?: CloudLinkOptions["log"]) {
  const runtimes: Runtime[] = [];
  const open = vi.fn(async (..._args: unknown[]) => ready() as never);
  let state = listed;
  const link = new CloudWorkspaceLink({
    api: { open: open as never, ...(clock.serverNow ? { serverNow: clock.serverNow } : {}) },
    target: { orgId: "org-1", workspaceId: "ws-1" },
    clientInstallationId: "install-1",
    workspaceState: () => state,
    appVersion: "0.1.0",
    ...(clock.now ? { now: clock.now } : {}),
    ...(log ? { log } : {}),
    random: { bytes: (length) => new Uint8Array(length).fill(9) },
    createSocket: (url) => {
      const runtime = new Runtime();
      runtime.url = url;
      configure?.(runtime);
      runtimes.push(runtime);
      queueMicrotask(() => runtime.onopen?.());
      return runtime as never;
    },
  });
  let configure: ((runtime: Runtime) => void) | null = null;
  const states: WorkspaceConnectionState[] = [];
  link.onState((next) => states.push(next));
  return { link, open, runtimes, states, list: (next: string | null) => (state = next), each: (run: (runtime: Runtime) => void) => (configure = run) };
}

/**
 * The account service's `open` for one phone, as terminalx-saas answers it
 * (`CloudWorkspaceController.open`): a ready attachment asked for with
 * `refreshPairing` is issued again under a new id and waits for the runtime;
 * one that is still waiting is left as it is. The runtime completes a waiting
 * one between two requests, after `polls` requests have found it waiting.
 */
function service(h: ReturnType<typeof harness>, polls = 0) {
  const issued = { count: 1, ready: true, left: 0 };
  h.open.mockImplementation(async (...args: unknown[]) => {
    if (!issued.ready) {
      if (issued.left === 0) issued.ready = true;
      else issued.left -= 1;
    }
    if (issued.ready && (args[3] as { refreshPairing?: boolean }).refreshPairing === true) {
      issued.count += 1;
      issued.ready = false;
      issued.left = polls;
    }
    const id = `a${issued.count}`;
    return (issued.ready ? ready({ id }) : { id, workspaceId: "ws-1", state: "waiting-for-runtime", authority: "participate", expiresAt: NOW + 600_000 }) as never;
  });
  return issued;
}

const settle = async () => {
  for (let index = 0; index < 40; index++) await Promise.resolve();
};
const connected = async (h: ReturnType<typeof harness>) => waitFor(() => expect(h.link.state.state).toBe("connected"));

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => vi.useRealTimers());

describe("the phone's connection to a cloud workspace", () => {
  it("opens, attaches with the ticket, runs the encrypted handshake, and negotiates as a participant", async () => {
    const h = harness();
    h.link.start();
    await connected(h);
    const runtime = h.runtimes[0];
    expect(h.open).toHaveBeenCalledWith("org-1", "ws-1", "install-1", { refreshPairing: false });
    expect(runtime.url).toBe(`wss://cell.example.test/v1/connect/${relayHostId}`);
    // The relay sees the single-use invite and the attach ticket, never the device credential.
    expect(runtime.auth).toEqual({ type: "relay-auth", v: 2, mode: "connect", credential: "i".repeat(43), attachTicket: "attach-jwt" });
    expect(runtime.deviceToken).toBe("device-token-0123456789");
    expect(runtime.requests.map((request) => request.method)).toEqual(["pairing.provisionRelay", "rpc.hello"]);
    expect(runtime.requests[1].params).toEqual({ protocol: "terminalx-workspace-rpc/1", client: { app: "terminalx-mobile", version: "0.1.0" }, want: [...PHONE_CAPABILITIES] });
    // Read-only files/Git (PRO-626) plus terminals, live session controls, and attachments (PRO-632) are negotiated.
    expect(PHONE_CAPABILITIES).toEqual(expect.arrayContaining(["fs/1", "git/1", "pty/1", "pty/2", "agent-pty/1", "session/4", "composer/3", "composer/4", "cloud-desktop/1"]));
    expect(h.link.state).toEqual({ state: "connected", runtimeGeneration: 3, runtimeEpoch: "e1", runtimeVersion: "0.2.7", capabilities: [...PHONE_CAPABILITIES], authority: "participate", you: { userId: "u-me", role: "driver", canApprove: false } });
    expect(h.states.map((state) => state.state)).toEqual(["opening", "connecting", "connected"]);
    expect(h.link.problem).toBeNull();
  });

  it("carries the shared workspace RPC client: calls, answers and notifications", async () => {
    const h = harness();
    const client = new WorkspaceRpcClient(h.link, () => "req-1");
    h.link.start();
    await connected(h);
    expect(await client.call("session.tabs", {})).toEqual({ tabs: [{ tabId: "t1" }] });
    const events: string[] = [];
    client.onNotification((notification) => events.push(notification.event));
    h.runtimes[0].encrypted({ event: "collab.presence", params: { participants: [] } });
    await waitFor(() => expect(events).toEqual(["collab.presence"]));
    client.close();
  });

  it.each([
    ["suspended", "suspended"],
    ["archived", "suspended"],
    [null, "stopped"],
  ] as const)("never asks to open a workspace the list calls %s: it parks, and nothing resumes", async (listed, expected) => {
    const h = harness(listed);
    h.link.start();
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.link.state.state).toBe(expected);
    expect(h.open).not.toHaveBeenCalled();
    expect(h.runtimes).toEqual([]);
  });

  it("opens an attention-required workspace without waking it when its runtime is online", async () => {
    const h = harness("attention-required");
    h.link.start();
    await connected(h);
    expect(h.open).toHaveBeenCalled();
  });

  it("connects once the list says a parked workspace is running", async () => {
    const h = harness("suspended");
    h.link.start();
    await settle();
    expect(h.open).not.toHaveBeenCalled();
    // Someone resumed it elsewhere; the list was read again.
    h.list("provisioning");
    h.link.listChanged();
    await settle();
    expect(h.link.state.state).toBe("waitingForRuntime");
    expect(h.open).not.toHaveBeenCalled();
    h.list("ready");
    h.link.listChanged();
    await connected(h);
    expect(h.open).toHaveBeenCalledTimes(1);
  });

  it("waits for a runtime that is not ready yet, asking again", async () => {
    const h = harness();
    h.open.mockResolvedValueOnce({ id: "a1", workspaceId: "ws-1", state: "waiting-for-runtime", authority: "participate", expiresAt: NOW } as never);
    h.link.start();
    await settle();
    expect(h.link.state.state).toBe("waitingForRuntime");
    await vi.advanceTimersByTimeAsync(2_000);
    await connected(h);
    expect(h.open).toHaveBeenCalledTimes(2);
  });

  it("tells an unreachable service (retried) from a refusal (not retried until the list changes)", async () => {
    const offline = harness();
    offline.open.mockRejectedValueOnce(new CloudApiError("cloud_workspace_unavailable", null));
    offline.link.start();
    await settle();
    expect(offline.link.state).toMatchObject({ state: "reconnecting", attempt: 1, reason: "api:cloud_workspace_unavailable" });
    expect(offline.link.problem).toEqual({ kind: "api", code: "cloud_workspace_unavailable", unreachable: true });
    await vi.advanceTimersByTimeAsync(1_000);
    await connected(offline);

    const log = vi.fn();
    const refused = harness("ready", { now: () => NOW }, log);
    refused.open.mockRejectedValue(new CloudApiError("cloud_workspace_not_found", 404));
    refused.link.start();
    await settle();
    expect(refused.link.state.state).toBe("stopped");
    expect(refused.link.problem).toEqual({ kind: "api", code: "cloud_workspace_not_found", unreachable: false });
    // The refusal goes to the connection log with its stage and code, so a report can include them (#1290).
    expect(log).toHaveBeenCalledWith("error", "Cloud workspace connect refused", "workspace ws-1 · stage open · code cloud_workspace_not_found · HTTP 404");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(refused.open).toHaveBeenCalledTimes(1);
    // A list that says the same as before causes no further request, however often it is read.
    refused.link.listChanged();
    refused.link.listChanged();
    await settle();
    expect(refused.open).toHaveBeenCalledTimes(1);
    // The person asks (or the listed state changes): it tries again.
    refused.open.mockResolvedValue(ready() as never);
    refused.link.reconnect();
    await connected(refused);
  });

  it("reconnects after the network drops with the resume credential and a new ticket, and reports the reason meanwhile", async () => {
    const h = harness();
    h.link.start();
    await connected(h);
    h.runtimes[0].drop(1006);
    expect(h.link.state).toMatchObject({ state: "reconnecting", attempt: 1, reason: "relay:1006" });
    // Frames are refused at once while down, so the RPC client resends after the reconnect.
    expect(h.link.send({ id: "x", method: "session.tabs" })).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await connected(h);
    expect(h.open).toHaveBeenCalledTimes(2);
    // The same pairing: no new invite is asked for, and the relay gets the resume credential.
    expect(h.open.mock.calls[1][3]).toEqual({ refreshPairing: false });
    expect(h.runtimes[1].auth).toMatchObject({ v: 2, attachTicket: "attach-jwt" });
    expect(h.runtimes[1].auth!.credential).not.toBe("i".repeat(43));
    // A resume connection installs nothing new.
    expect(h.runtimes[1].requests.map((request) => request.method)).toEqual(["rpc.hello"]);
  });

  it("asks for a new pairing when the relay refuses the credential itself", async () => {
    const h = harness();
    h.link.start();
    await connected(h);
    h.runtimes[0].drop(4401);
    await vi.advanceTimersByTimeAsync(1_000);
    await connected(h);
    expect(h.open.mock.calls[1][3]).toEqual({ refreshPairing: true });
    expect(h.runtimes[1].auth!.credential).toBe("i".repeat(43));
  });

  it("stops and says an update is needed when the runtime speaks a newer protocol", async () => {
    const h = harness();
    h.link.start();
    await connected(h);
    h.runtimes[0].drop(4103);
    expect(h.link.state.state).toBe("updateRequired");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.open).toHaveBeenCalledTimes(1);
  });

  it("does not accept a runtime of another generation than its ticket, or one that grants a phone runtime scope", async () => {
    const older = harness();
    older.each((runtime) => (runtime.generation = 2));
    older.link.start();
    await waitFor(() => expect(older.link.state.state).toBe("reconnecting"));
    expect(older.link.state).toMatchObject({ reason: "relay:4101" });
    expect(older.states.some((state) => state.state === "connected")).toBe(false);

    const generous = harness();
    generous.each((runtime) => (runtime.authority = "manage"));
    generous.link.start();
    await waitFor(() => expect(generous.link.state.state).toBe("reconnecting"));
    expect(generous.states.some((state) => state.state === "connected")).toBe(false);
    expect(generous.link.problem).toMatchObject({ kind: "protocol" });
  });

  it("refuses an offer that is not a session-scope, authenticated relay offer", async () => {
    for (const fields of [{ scope: "runtime" }, { identityMode: "inherit" }, { relay: undefined }]) {
      const h = harness();
      h.open.mockResolvedValue(ready({ pairingCode: pairingCode(fields) }) as never);
      h.link.start();
      await settle();
      expect(h.link.state.state).toBe("reconnecting");
      expect(h.runtimes).toEqual([]);
    }
  });

  it("reports the relay's refusal code, and never sends the device credential before the encrypted channel is up", async () => {
    const h = harness();
    h.each((runtime) => (runtime.refuse = 4404));
    h.link.start();
    await waitFor(() => expect(h.link.state.state).toBe("reconnecting"));
    expect(h.link.state).toMatchObject({ reason: "relay:4404" });
    expect(h.link.problem).toEqual({ kind: "relay", code: 4404 });
    expect(h.runtimes[0].deviceToken).toBeNull();
  });

  it("closes for good: no retry, no late state", async () => {
    const h = harness();
    h.link.start();
    await connected(h);
    h.link.close();
    expect(h.link.state.state).toBe("idle");
    expect(h.runtimes[0].readyState).toBe(3);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.open).toHaveBeenCalledTimes(1);
    expect(h.states.at(-1)).toEqual({ state: "idle" });
  });

  describe("a phone whose clock is wrong", () => {
    const real = Date.now;
    afterEach(() => {
      Date.now = real;
    });

    it("judges a ticket's expiry by the server's clock, so a phone 55 s ahead still connects", async () => {
      // By the phone's own clock the 60 s ticket has 5 s left, under the margin.
      Date.now = () => NOW + 55_000;
      const h = harness("ready", { serverNow: () => NOW });
      h.link.start();
      await connected(h);
      expect(h.open).toHaveBeenCalledTimes(1);
    });

    it("never asks again without a pause when a ticket is too old, and stops after a few tries", async () => {
      // No server time known, and the phone is far ahead: every ticket looks expired.
      Date.now = () => NOW + 120_000;
      const h = harness("ready", {});
      h.open.mockImplementation(async () => ready({ pairingCode: pairingCode({ relay: { v: 1, directorUrl: "https://relay.example.test", cellUrl: "https://cell.example.test", assignmentEpoch: 1, relayHostId, inviteToken: "i".repeat(43), inviteExpiresAt: NOW + 120_000 + 5 * 60_000, e2eeFraming: 2 } }) }) as never);
      h.link.start();
      await settle();
      expect(h.link.state).toMatchObject({ state: "reconnecting", attempt: 1, reason: "ticket" });
      expect((h.link.state as { retryInMs: number }).retryInMs).toBeGreaterThanOrEqual(125);
      // No tight loop: one request so far, and none without time passing.
      await settle();
      expect(h.open).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(h.link.state.state).toBe("stopped");
      expect(h.link.problem).toEqual({ kind: "gave-up" });
      expect(h.open).toHaveBeenCalledTimes(MAX_ATTEMPTS + 1);
      expect(h.runtimes).toEqual([]);
    });
  });

  it("stops trying after a number of failures in a row, and tries again only when asked", async () => {
    const h = harness();
    h.open.mockRejectedValue(new CloudApiError("cloud_provider_unavailable", 503));
    h.link.start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(h.link.state.state).toBe("stopped");
    expect(h.link.problem).toEqual({ kind: "gave-up" });
    expect(h.open).toHaveBeenCalledTimes(MAX_ATTEMPTS + 1);
    // Left alone, and with the list read again and again, it asks nothing more.
    h.link.listChanged();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(h.open).toHaveBeenCalledTimes(MAX_ATTEMPTS + 1);
    h.open.mockResolvedValue(ready() as never);
    h.link.reconnect();
    await connected(h);
  });

  it("backs off and gives up on a connection that keeps authenticating and then dropping", async () => {
    const h = harness();
    h.link.start();
    const delays: number[] = [];
    for (let drop = 0; drop < 40 && h.link.problem?.kind !== "gave-up"; drop++) {
      await connected(h);
      // Up for a moment only, then gone again.
      h.runtimes.at(-1)!.drop(1006);
      if (h.link.state.state !== "reconnecting") break;
      delays.push(h.link.state.retryInMs);
      await vi.advanceTimersByTimeAsync(h.link.state.retryInMs + 10);
    }
    // Each drop counted: the pauses grew, and it stopped by itself.
    expect(h.link.state.state).toBe("stopped");
    expect(h.link.problem).toEqual({ kind: "gave-up" });
    expect(h.open).toHaveBeenCalledTimes(MAX_ATTEMPTS + 1);
    expect(delays.at(-1)!).toBeGreaterThan(delays[0]! * 8);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(h.open).toHaveBeenCalledTimes(MAX_ATTEMPTS + 1);
  });

  it("forgets earlier failures once a connection has stayed up for a while", async () => {
    const h = harness();
    h.link.start();
    await connected(h);
    h.runtimes[0].drop(1006);
    expect(h.link.state).toMatchObject({ attempt: 1 });
    await vi.advanceTimersByTimeAsync(1_000);
    await connected(h);
    // Dropped again before it was stable: the count goes on.
    h.runtimes[1].drop(1006);
    expect(h.link.state).toMatchObject({ attempt: 2 });
    await vi.advanceTimersByTimeAsync(1_000);
    await connected(h);
    await vi.advanceTimersByTimeAsync(STABLE_AFTER_MS + 100);
    h.runtimes[2].drop(1006);
    expect(h.link.state).toMatchObject({ attempt: 1 });
  });

  it("asks less and less often for a runtime that is not ready, and stops", async () => {
    const h = harness();
    h.open.mockResolvedValue({ id: "a1", workspaceId: "ws-1", state: "waiting-for-runtime", authority: "participate", expiresAt: NOW } as never);
    h.link.start();
    await settle();
    await vi.advanceTimersByTimeAsync(1_600);
    expect(h.open).toHaveBeenCalledTimes(2);
    // The second wait is longer than the first.
    await vi.advanceTimersByTimeAsync(1_600);
    expect(h.open).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(h.open).toHaveBeenCalledTimes(MAX_WAITS + 1);
    expect(h.link.state.state).toBe("stopped");
    expect(h.link.problem).toEqual({ kind: "gave-up" });
  });

  it("waits for the list, without asking, while a workspace is starting", async () => {
    const h = harness("resuming");
    h.link.start();
    await settle();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.link.state.state).toBe("waitingForRuntime");
    expect(h.open).not.toHaveBeenCalled();
    h.list("ready");
    h.link.listChanged();
    await connected(h);
  });

  it("says an update is needed when the API answers in a shape this app does not know, and does not retry", async () => {
    const h = harness();
    h.open.mockRejectedValue(new CloudApiError("cloud_workspace_invalid_response", 200));
    h.link.start();
    await settle();
    expect(h.link.state.state).toBe("updateRequired");
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.open).toHaveBeenCalledTimes(1);
  });

  it("takes an older runtime that does not state an authority at the API's word", async () => {
    const h = harness();
    h.each((runtime) => (runtime.authority = undefined as never));
    h.link.start();
    await connected(h);
    expect(h.link.state).toMatchObject({ authority: "participate" });
  });

  it("asks for a new pairing after it was closed and started again (the app came back)", async () => {
    const h = harness();
    h.link.start();
    await connected(h);
    h.link.close();
    h.link.start();
    await connected(h);
    expect(h.open.mock.calls[1][3]).toEqual({ refreshPairing: true });
  });

  // #448: the service issues a ready attachment again every time a new pairing is asked for, so asking on each poll never sees it ready.
  describe("against a service that issues the attachment again for each new pairing asked for", () => {
    const refreshes = (h: ReturnType<typeof harness>) => h.open.mock.calls.map((call) => (call[3] as { refreshPairing: boolean }).refreshPairing);

    it("is live again after the app was in the background: the new pairing is asked for once", async () => {
      const h = harness();
      const issued = service(h);
      h.link.start();
      await connected(h);
      // Home, then back (`CloudWorkspaceSession.pause` and `resume`).
      h.link.close();
      h.link.start();
      await settle();
      expect(h.link.state.state).toBe("waitingForRuntime");
      await vi.advanceTimersByTimeAsync(2_000);
      await connected(h);
      expect(refreshes(h)).toEqual([false, true, false]);
      // One new attachment, not one per poll.
      expect(issued.count).toBe(2);
      await vi.advanceTimersByTimeAsync(STABLE_AFTER_MS);
      expect(h.open).toHaveBeenCalledTimes(3);
    });

    it("is live again when the runtime takes a few polls to complete the new attachment", async () => {
      const h = harness();
      const issued = service(h, 2);
      h.link.start();
      await connected(h);
      h.link.close();
      h.link.start();
      await vi.advanceTimersByTimeAsync(15_000);
      await connected(h);
      expect(refreshes(h)).toEqual([false, true, false, false, false]);
      expect(issued.count).toBe(2);
    });

    it("is live again after the relay refused the credential (a workspace that was stopped and started)", async () => {
      const h = harness();
      const issued = service(h);
      h.link.start();
      await connected(h);
      h.runtimes[0].drop(4401);
      await vi.advanceTimersByTimeAsync(5_000);
      await connected(h);
      expect(refreshes(h)).toEqual([false, true, false]);
      expect(issued.count).toBe(2);
      expect(h.runtimes[1].auth!.credential).toBe("i".repeat(43));
    });

    it("asks again for a new pairing when the answer to the first ask never came", async () => {
      const h = harness();
      const issued = service(h);
      h.link.start();
      await connected(h);
      h.link.close();
      const answer = h.open.getMockImplementation()!;
      h.open.mockRejectedValueOnce(new CloudApiError("cloud_workspace_unavailable", null));
      h.link.start();
      await settle();
      expect(h.link.state.state).toBe("reconnecting");
      h.open.mockImplementation(answer);
      await vi.advanceTimersByTimeAsync(5_000);
      await connected(h);
      expect(refreshes(h)).toEqual([false, true, true, false]);
      expect(issued.count).toBe(2);
    });
  });

  it("reports negotiated fs/1, git/1, pty, session/4, and composer capabilities and degrades cleanly on older runtimes (PRO-626, PRO-632)", async () => {
    const none = {
      hasFiles: false,
      hasGit: false,
      hasTerminal: false,
      hasAgentTerminal: false,
      hasDesktop: false,
      hasSessionControls: false,
      hasAttachments: false,
      hasFileAttachments: false,
    };
    const current = harness();
    current.link.start();
    await connected(current);
    expect(cloudCapabilities(current.link.state)).toEqual({
      hasFiles: true,
      hasGit: true,
      hasTerminal: true,
      hasAgentTerminal: true,
      hasDesktop: true,
      hasSessionControls: true,
      hasAttachments: true,
      hasFileAttachments: true,
    });
    current.link.close();
    expect(cloudCapabilities(current.link.state)).toEqual(none);

    const older = harness();
    older.each((runtime) => (runtime.withheld = ["fs/1", "git/1", "pty/1", "pty/2", "agent-pty/1", "cloud-desktop/1", "session/4", "composer/3", "composer/4"]));
    older.link.start();
    await connected(older);
    expect(cloudCapabilities(older.link.state)).toEqual(none);
    older.link.close();

    const partial = harness();
    partial.each((runtime) => (runtime.withheld = ["git/1", "agent-pty/1", "cloud-desktop/1", "session/4", "composer/4"]));
    partial.link.start();
    await connected(partial);
    expect(cloudCapabilities(partial.link.state)).toEqual({
      hasFiles: true,
      hasGit: false,
      hasTerminal: true,
      hasAgentTerminal: false,
      hasDesktop: false,
      hasSessionControls: false,
      hasAttachments: true,
      hasFileAttachments: false,
    });
    partial.link.close();
  });
});
