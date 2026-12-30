import { describe, expect, it } from "vitest";
import type { AgentEvent, Payload } from "./events";
import { buildTranscript } from "./transcript";

/** As Codex 0.180 asked for a command outside its sandbox, with other paths and ids. */
const COMMAND = {
  availableDecisions: ["accept", { acceptWithExecpolicyAmendment: { execpolicy_amendment: ["touch", "/work/kept"] } }, "cancel"],
  command: "/bin/zsh -lc 'touch /work/kept'",
  commandActions: [{ command: "touch /work/kept", type: "unknown" }],
  cwd: "/work/notes", environmentId: "local", itemId: "call_1", kind: "command", proposedExecpolicyAmendment: ["touch", "/work/kept"],
  reason: "Run touch /work/kept?", startedAtMs: 1_800_000_000_000, threadId: "thread-1", turnId: "turn-1",
};

/** As Codex 0.180 asked for more access with its `request_permissions_tool` turned on, with other paths and ids. */
const ACCESS = {
  threadId: "thread-1", turnId: "turn-1", itemId: "call_1", environmentId: "local", startedAtMs: 1_800_000_000_000, cwd: "/work/notes",
  reason: "Write the report beside the project",
  permissions: {
    network: { enabled: true },
    fileSystem: { read: null, write: ["/work/beside"], entries: [{ path: { type: "path", path: "/work/beside" }, access: "write" }] },
  },
};

function asks(toolName: string, input: Record<string, unknown>) {
  const payload: Payload = {
    type: "permission_requested", requestId: "0", toolUseId: "call_1", toolName, input, cwd: "/work/notes", title: "Codex requests approval",
    ...(typeof input.reason === "string" ? { description: input.reason } : {}),
    options: [{ id: "allow", label: "Allow once", kind: "allow_once" }, { id: "deny", label: "Deny", kind: "deny" }],
  };
  const event = { v: 1, sessionId: "s", tabId: "t", seq: 1, ts: "2026-12-30T10:00:00.000Z", agent: "codex", payload } as AgentEvent;
  return buildTranscript([event], true).pendingAsks[0];
}

describe("a native Codex approval", () => {
  it("asks about the command, not about the name its protocol has for the request", () => {
    const ask = asks("item/commandExecution/requestApproval", COMMAND);
    expect(ask).toMatchObject({ requestId: "0", kind: "permission", toolName: "Bash", input: { command: COMMAND.command, cwd: "/work/notes", justification: "Run touch /work/kept?" } });
    expect(Object.keys(ask.input as object).sort()).toEqual(["command", "cwd", "justification"]);
    expect([ask.description, ask.more]).toEqual([undefined, undefined]);
    expect(ask.options?.map((option) => option.id)).toEqual(["allow", "deny"]);
  });

  it.each([
    ["the network", { networkApprovalContext: { host: "example.com", protocol: "https" } }],
    ["another environment", { environmentId: "cloud" }],
    ["a field of a later Codex", { somethingNew: true }],
  ])("says when it asks for more than the command: %s", (_what, wider) => {
    const ask = asks("item/commandExecution/requestApproval", { ...COMMAND, ...wider });
    expect(ask.more).toEqual(wider);
    expect(ask.input).toMatchObject(wider);
  });

  it("asks about a change, and says where it is, as the request names none", () => {
    const ask = asks("item/fileChange/requestApproval", { threadId: "thread-1", turnId: "turn-1", itemId: "call_1", startedAtMs: 1, reason: null, grantRoot: "/work" });
    expect(ask).toMatchObject({ toolName: "apply_patch", title: "The change is shown in the chat.", more: { grantRoot: "/work" } });
  });

  it("says which access it asks for", () => {
    const ask = asks("item/permissions/requestApproval", ACCESS);
    expect(ask).toMatchObject({ toolName: "request_permissions", title: "Use the network\nWrite to /work/beside", input: { cwd: "/work/notes", justification: ACCESS.reason, permissions: ACCESS.permissions } });
    expect([ask.description, ask.more]).toEqual([undefined, undefined]);
  });

  it.each([
    ["a pattern", { fileSystem: { entries: [{ path: { type: "glob_pattern", pattern: "/work/**" }, access: "read" }] } }],
    ["a folder it wants closed", { fileSystem: { entries: [{ path: { type: "path", path: "/work" }, access: "deny" }] } }],
    ["a path that would look like two lines", { fileSystem: { write: ["/work\nUse the network"] } }],
    ["a field of a later Codex", { network: { enabled: true, hosts: ["example.com"] } }],
    ["nothing", {}],
  ])("shows the access as it was asked where it has no words for it: %s", (_what, permissions) => {
    const ask = asks("item/permissions/requestApproval", { ...ACCESS, permissions });
    expect(ask).toMatchObject({ toolName: "request_permissions", title: "Codex requests approval", more: { permissions } });
  });

  it("leaves every other request as it was asked", () => {
    const input = { command: "git push", kind: "x" };
    expect(asks("Bash", input)).toMatchObject({ toolName: "Bash", title: "Codex requests approval", input });
    expect(asks("Bash", input).more).toBeUndefined();
  });
});
