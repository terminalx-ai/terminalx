import { describe, expect, it, vi } from "vitest";
import type { HostConnection } from "../transport/connection";
import { HostApi, type NewSessionOptions } from "./host-api";
import { agentDefaults, blocked, chooseModel, chooseStartTarget, estimatedBase64Bytes, initialChoices, MAX_NEW_SESSION_IMAGES, request, selectedStartTarget, validateInitialImages } from "./new-session";

vi.mock("expo-crypto", () => ({ randomUUID: () => "client-id" }));
vi.mock("expo-secure-store", () => {
  const store = new Map<string, string>();
  return {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY: 5,
    getItemAsync: async (key: string) => store.get(key) ?? null,
    setItemAsync: async (key: string, value: string) => { store.set(key, value); },
    deleteItemAsync: async (key: string) => { store.delete(key); },
  };
});

const options: NewSessionOptions = {
  projects: [{ id: "p-notes", name: "notes", git: false, lastUsed: false }, { id: "p-repo", name: "terminalx", git: true, lastUsed: true, repositorySettings: { filesToCopy: [".env*"] } }],
  agents: [
    { id: "opencode", name: "OpenCode", available: false, installHint: "brew install opencode", effort: false, permissionModes: false, models: [] },
    { id: "codex", name: "Codex", available: true, installHint: "", effort: true, permissionModes: true, models: [
      { id: "gpt-5", label: "GPT-5", isDefault: false, efforts: ["low", "high"], defaultEffort: "low" },
      { id: "gpt-5.6", label: "GPT-5.6", isDefault: true, efforts: ["medium", "high", "xhigh"], defaultEffort: "medium" },
    ] },
  ],
  modes: [{ id: "plan", label: "Plan" }, { id: "bypassPermissions", label: "Bypass permissions" }],
  defaultMode: "bypassPermissions",
  nativeCodex: false,
};

describe("the phone's new-session form", () => {
  it("opens as the desktop's view does: the last project, the first installed agent, its defaults", () => {
    expect(initialChoices(options)).toEqual({ where: { projectId: "p-repo", useWorktree: true }, agent: "codex", model: "gpt-5.6", effort: "medium", mode: "bypassPermissions", account: null, title: "", text: "" });
    expect(initialChoices({ ...options, projects: [] }).where).toEqual({ quick: true });
    expect(agentDefaults(null)).toEqual({ agent: null, model: "", effort: null, account: null });
  });

  it("honors the desktop's default agent, model and effort when offered", () => {
    const withClaude: NewSessionOptions = {
      ...options,
      agents: [
        { id: "claude", name: "Claude Code", available: true, installHint: "", effort: true, permissionModes: true, models: [
          { id: "opus", label: "Opus", isDefault: true, efforts: ["high"], defaultEffort: "high" },
        ] },
        ...options.agents,
      ],
      defaultAgent: "codex",
      defaultModel: "gpt-5",
      defaultEffort: "high",
    };
    expect(initialChoices(withClaude)).toMatchObject({ agent: "codex", model: "gpt-5", effort: "high" });
    // Unsupported effort falls back to the chosen model's default effort.
    expect(initialChoices({ ...withClaude, defaultEffort: "xhigh" })).toMatchObject({ agent: "codex", model: "gpt-5", effort: "low" });
    // Unavailable default agent falls back to the first available agent.
    expect(initialChoices({ ...withClaude, defaultAgent: "opencode", defaultModel: "x" })).toMatchObject({ agent: "claude", model: "opus", effort: "high" });
  });

  it("keeps an effort across models only when the new model offers it", () => {
    const codex = options.agents[1];
    const start = { ...initialChoices(options), effort: "high" };
    expect(chooseModel(start, codex, "gpt-5")).toMatchObject({ model: "gpt-5", effort: "high" });
    expect(chooseModel({ ...start, effort: "xhigh" }, codex, "gpt-5")).toMatchObject({ model: "gpt-5", effort: "low" });
    expect(chooseModel(start, codex, "no-such-model")).toBe(start);
  });

  it("says what is missing before it can start", () => {
    const ready = { ...initialChoices(options), text: "Fix the login redirect" };
    expect(blocked(ready, options)).toBeNull();
    expect(blocked({ ...ready, text: "  " }, options)).toBe("Write the first message.");
    expect(blocked({ ...ready, where: null }, options)).toBe("Choose a project or a quick chat.");
    expect(blocked({ ...ready, where: { projectId: "p-notes", useWorktree: true } }, options)).toContain("not a Git repository");
    expect(blocked({ ...ready, where: { projectId: "gone", useWorktree: false } }, options)).toBe("That project is no longer on this computer.");
    expect(blocked({ ...ready, agent: "opencode" }, options)).toBe("OpenCode is not installed on this computer.");
    expect(request(ready)).toEqual({ where: { projectId: "p-repo", useWorktree: true }, agent: "codex", model: "gpt-5.6", effort: "medium", mode: "bypassPermissions", title: "", text: "Fix the login redirect" });
  });
});

describe("the computer's side of a new session", () => {
  const api = (request: ReturnType<typeof vi.fn>) => new HostApi({ request, onEvent: () => () => {} } as unknown as HostConnection);

  it("notifies an open settings view when the computer's file changes and removes listeners on close", () => {
    let event!: (value: { method: string }) => void;
    const host = new HostApi({ onEvent: (listener: typeof event) => { event = listener; return () => {}; } } as unknown as HostConnection);
    const changed = vi.fn();
    const stop = host.onSettingsChanged(changed);
    event({ method: "settings.changed" });
    expect(changed).toHaveBeenCalledTimes(1);
    event({ method: "sessions.changed" });
    expect(changed).toHaveBeenCalledTimes(1);
    stop();
    event({ method: "settings.changed" });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it("asks only a Mac that says it can start sessions for a phone", async () => {
    const old = vi.fn(async (method: string) => method === "sync.capabilities" ? { ok: true, value: { sendIds: 1 } } : { ok: false, refusal: { message: "unknown method" } });
    const host = api(old);
    await expect(host.newSessionOptions()).resolves.toBeNull();
    await expect(host.createSession(request({ ...initialChoices(options), text: "hi" }), "draft")).resolves.toEqual({ created: false, message: "Update TerminalX on this computer to start sessions from your phone." });
    await expect(host.macSettings()).resolves.toBeNull();
    expect(old.mock.calls.map((call) => call[0])).toEqual(["sync.capabilities"]);
  });

  it("sends the choices and the draft id, and reads back the session it started", async () => {
    const calls: [string, unknown][] = [];
    const host = vi.fn(async (method: string, params?: unknown) => {
      calls.push([method, params]);
      if (method === "sync.capabilities") return { ok: true, value: { sendIds: 1, sessionCreate: 1, macSettings: 1 } };
      if (method === "sessions.options") return { ok: true, value: options };
      return { ok: true, value: { sessionId: "s-1", tabId: "t-1", title: "Fix it", native: true, sent: { status: "sent", queued: false } } };
    });
    await expect(api(host).newSessionOptions()).resolves.toEqual(options);
    const created = await api(host).createSession({ where: { projectId: "p-repo", useWorktree: false }, agent: "codex", model: "gpt-5.6", effort: "medium", mode: "plan", title: " ", text: "Fix it" }, "draft-1");
    expect(created).toEqual({ created: true, sessionId: "s-1", tabId: "t-1", title: "Fix it", native: true, queued: false });
    expect(calls.find(([method]) => method === "sessions.create")?.[1]).toEqual({ projectId: "p-repo", useWorktree: false, agent: "codex", model: "gpt-5.6", effort: "medium", mode: "plan", text: "Fix it", clientMessageId: "draft-1" });
  });

  it("opens a session whose first message was not sent, and says why", async () => {
    const host = vi.fn(async (method: string) => method === "sync.capabilities"
      ? { ok: true, value: { sessionCreate: 1 } }
      : { ok: true, value: { sessionId: "s-1", tabId: "t-1", title: "Hi", native: false, sendError: "The agent is busy; the mobile prompt must wait." } });
    await expect(api(host).createSession({ where: { quick: true }, agent: "claude", model: "", text: "Hi" })).resolves.toEqual({ created: true, sessionId: "s-1", tabId: "t-1", title: "Hi", native: false, sendError: "The agent is busy; the mobile prompt must wait." });
  });

  it("reads and changes Native Codex, and keeps the computer's refusal", async () => {
    const host = vi.fn(async (method: string, params?: { nativeCodex?: boolean }) => {
      if (method === "sync.capabilities") return { ok: true, value: { macSettings: 1 } };
      if (method === "mac.settings") return { ok: true, value: { nativeCodex: false } };
      if (params?.nativeCodex === false) return { ok: false, refusal: { message: "this paired device is read-only" } };
      return { ok: true, value: { nativeCodex: true } };
    });
    await expect(api(host).macSettings()).resolves.toEqual({ nativeCodex: false });
    await expect(api(host).setNativeCodex(true)).resolves.toEqual({ nativeCodex: true });
    await expect(api(host).setNativeCodex(false)).rejects.toThrow("read-only");
  });
});

it("reads source and lock metadata only from a runtime advertising layered configuration", async () => {
  const value = { values: { branchPrefix: { value: "team/", source: "managed", locked: true, redacted: false } }, registry: [], warnings: [], trust: null };
  const request = vi.fn(async (method: string) => ({ ok: true, value: method === "sync.capabilities" ? { layeredConfiguration: 1 } : value }));
  const host = new HostApi({ request, onEvent: () => () => {} } as unknown as HostConnection);
  await expect(host.configuration("opaque-project")).resolves.toEqual(value);
  expect(request).toHaveBeenCalledWith("configuration.resolve", { projectId: "opaque-project" });
  const old = vi.fn(async () => ({ ok: true, value: {} }));
  await expect(new HostApi({ request: old, onEvent: () => () => {} } as unknown as HostConnection).configuration()).resolves.toBeNull();
  expect(old).toHaveBeenCalledTimes(1);
});

describe("extended new-session start targets and initial images (PRO-629)", () => {
  const ready = { ...initialChoices(options), text: "Investigate flaky test" };
  const smallPng = { mediaType: "image/png", data: "iVBORw0KGgo=", name: "screen.png" };

  it("switches mutually exclusive Git start targets via chooseStartTarget and serializes only set fields", () => {
    const withBase = chooseStartTarget(ready, { kind: "baseRef", baseRef: " origin/main " });
    expect(selectedStartTarget(withBase)).toEqual({ kind: "baseRef", baseRef: "origin/main" });
    expect(request(withBase)).toMatchObject({ baseRef: "origin/main" });
    expect("checkoutBranch" in request(withBase)).toBe(false);
    expect("checkoutPr" in request(withBase)).toBe(false);

    const withBranch = chooseStartTarget(withBase, { kind: "branch", checkoutBranch: "feat/mobile" });
    expect(selectedStartTarget(withBranch)).toEqual({ kind: "branch", checkoutBranch: "feat/mobile" });
    expect(withBranch.baseRef).toBeUndefined();

    const withPr = chooseStartTarget(withBranch, { kind: "pr", checkoutPr: 422 });
    expect(selectedStartTarget(withPr)).toEqual({ kind: "pr", checkoutPr: 422 });
    expect(withPr.checkoutBranch).toBeUndefined();
    expect(request(withPr)).toMatchObject({ checkoutPr: 422 });

    const backToDefault = chooseStartTarget(withPr, { kind: "default" });
    expect(selectedStartTarget(backToDefault)).toEqual({ kind: "default" });
    expect(blocked(backToDefault, options)).toBeNull();
  });

  it("blocks conflicting targets, non-git targets, invalid image types, and >8 / >5 MiB images", () => {
    expect(blocked({ ...ready, baseRef: "main", checkoutBranch: "feat/a" }, options)).toContain("only one");
    expect(blocked({ ...ready, checkoutPr: 0 }, options)).toContain("valid pull request");
    expect(blocked({ ...ready, where: { quick: true }, baseRef: "main" }, options)).toContain("Quick chats cannot");
    expect(blocked({ ...ready, where: { projectId: "p-notes", useWorktree: false }, checkoutBranch: "main" }, options)).toContain("not a Git repository");

    expect(blocked({ ...ready, images: [smallPng] }, options)).toBeNull();
    expect(blocked({ ...ready, images: [{ mediaType: "image/svg+xml", data: "PHN2Zz4=" }] }, options)).toContain("Unsupported image format");
    expect(blocked({ ...ready, images: Array.from({ length: MAX_NEW_SESSION_IMAGES + 1 }, () => smallPng) }, options)).toContain("at most 8");

    const hugeBase64 = "A".repeat(7_000_000); // ~5.25 MiB decoded
    expect(estimatedBase64Bytes(hugeBase64)).toBeGreaterThan(5 * 1024 * 1024);
    expect(validateInitialImages([{ mediaType: "image/jpeg", data: hugeBase64 }])).toContain("5 MB");
  });

  it("forwards baseRef, checkoutBranch, checkoutPr, and images cleanly to sessions.create", async () => {
    const calls: [string, unknown][] = [];
    const host = vi.fn(async (method: string, params?: unknown) => {
      calls.push([method, params]);
      if (method === "sync.capabilities") return { ok: true, value: { sessionCreate: 1, sessionLifecycle: 1 } };
      return { ok: true, value: { sessionId: "s-2", tabId: "t-2", title: "PR #422", native: true, sent: { status: "sent", queued: false } } };
    });
    const api = new HostApi({ request: host, onEvent: () => () => {} } as unknown as HostConnection);
    const req = request({ ...chooseStartTarget(ready, { kind: "pr", checkoutPr: 422 }), images: [smallPng] });
    const res = await api.createSession(req, "draft-422");
    expect(res).toEqual({ created: true, sessionId: "s-2", tabId: "t-2", title: "PR #422", native: true, queued: false });
    expect(calls.find(([m]) => m === "sessions.create")?.[1]).toEqual({
      projectId: "p-repo",
      useWorktree: true,
      agent: "codex",
      model: "gpt-5.6",
      effort: "medium",
      mode: "bypassPermissions",
      checkoutPr: 422,
      text: "Investigate flaky test",
      images: [smallPng],
      clientMessageId: "draft-422",
    });
  });
});
