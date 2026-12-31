import { describe, expect, it, vi } from "vitest";
import type { HostConnection } from "../transport/connection";
import { HostApi } from "./host-api";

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
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
}));

function hostApi(request: ReturnType<typeof vi.fn>, fitted = false) {
  return new HostApi({ request, onEvent: () => () => {}, reassemblesFragments: async () => fitted } as unknown as HostConnection);
}

describe("mobile transcript pages", () => {
  it("loads large histories one turn at a time, including earlier pages", async () => {
    const page = { events: [{ id: "event-1", sessionId: "session-1", tabId: "tab-1", harness: "codex", seq: 99, ts: "2026-09-15T00:00:00Z", payload: { type: "user_message", text: "Synthetic turn", queued: false } }], hasMore: true };
    const request = vi.fn(async (_method: string, params: { limit: number }) => {
      if (params.limit > 1) throw new Error("transcript response exceeds the host transport limit");
      return { ok: true, value: page };
    });
    const api = hostApi(request);
    await expect(api.tail("session-1", "tab-1")).resolves.toEqual(page);
    await expect(api.tail("session-1", "tab-1", 100)).resolves.toEqual(page);
    expect(request).toHaveBeenLastCalledWith("session.tail", { sessionId: "session-1", tabId: "tab-1", before: 100, limit: 1 });
  });

  it("preserves refusals and transport failures instead of reporting empty history", async () => {
    const request = vi.fn().mockResolvedValue({ ok: false, refusal: { code: "unavailable", message: "Transcript event 12 is too large to load on mobile." } });
    await expect(hostApi(request).tail("session", "tab")).rejects.toThrow("event 12 is too large");
    request.mockRejectedValueOnce(new Error("Connection closed"));
    await expect(hostApi(request).tail("session", "tab")).rejects.toThrow("Connection closed");
  });

  it.each([null, {}, { events: [], hasMore: true }, { events: [] }, { events: [{}], hasMore: false }])("rejects malformed pages: %j", async (value) => {
    const request = vi.fn().mockResolvedValue({ ok: true, value });
    await expect(hostApi(request).tail("session", "tab")).rejects.toThrow("invalid transcript page");
  });

  it("accepts empty history and forwards the exclusive event cursor", async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, value: { events: [], hasMore: false } });
    await expect(hostApi(request).tail("session", "tab", 12)).resolves.toEqual({ events: [], hasMore: false });
    expect(request).toHaveBeenCalledWith("session.tail", { sessionId: "session", tabId: "tab", before: 12, limit: 1 });
  });
});

describe("phone caching and sending ahead (#1283)", () => {
  const syncEvent = (seq: number) => ({ id: `event-${seq}`, sessionId: "session", tabId: "tab", harness: "codex", seq, ts: "2026-11-19T00:00:00Z", payload: { type: "user_message", text: `turn ${seq}` } });
  const cursor = (offset: number) => ({ offset, digest: String(offset % 10).repeat(64) });

  it("asks a Mac that bounds its pages for several earlier turns at a time", async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, value: { events: [], hasMore: false } });
    await hostApi(request, true).tail("session", "tab", 40);
    expect(request).toHaveBeenLastCalledWith("session.tail", { sessionId: "session", tabId: "tab", before: 40, limit: 10 });
  });

  it("sends a session list version kept from an earlier launch, and shows that list when it did not change", async () => {
    const sessions = [{ id: "kept" }];
    const request = vi.fn(async (method: string) => method === "sync.capabilities"
      ? { ok: true, value: { conditionalLists: 1 } }
      : { ok: true, value: { notModified: true, version: "v-launch" } });
    const api = hostApi(request);
    api.rememberList("sessions.summaries", {}, "v-launch", { sessions });
    expect(api.listVersion("sessions.summaries")).toBe("v-launch");
    expect(await (api as unknown as { list(method: string): Promise<unknown> }).list("sessions.summaries")).toEqual({ sessions, version: "v-launch" });
    expect(request).toHaveBeenLastCalledWith("sessions.summaries", { version: "v-launch" });
  });

  it("does not let a kept list replace one already read on this connection", async () => {
    const request = vi.fn(async (method: string) => method === "sync.capabilities"
      ? { ok: true, value: { conditionalLists: 1 } }
      : { ok: true, value: { sessions: [], version: "v-now" } });
    const api = hostApi(request);
    await api.summaries();
    api.rememberList("sessions.summaries", {}, "v-old", { sessions: [] });
    expect(api.listVersion("sessions.summaries")).toBe("v-now");
  });

  it("asks for a prefetch only from a Mac that names it, and stops it the same way", async () => {
    const older = vi.fn().mockResolvedValue({ ok: true, value: { transcript: 1 } });
    expect(await hostApi(older).prefetch(true, [])).toBe(false);
    expect(older).toHaveBeenCalledTimes(1);
    const request = vi.fn(async (method: string, params?: { enabled?: boolean }) => method === "sync.capabilities"
      ? { ok: true, value: { transcript: 1, prefetch: 1 } }
      : { ok: true, value: { enabled: params?.enabled } });
    const api = hostApi(request);
    const known = [{ sessionId: "session", tabId: "tab", cursor: cursor(20) }];
    expect(await api.prefetch(true, known)).toBe(true);
    expect(request).toHaveBeenLastCalledWith("sync.prefetch", { enabled: true, known });
    expect(await api.prefetch(false)).toBe(false);
    expect(request).toHaveBeenLastCalledWith("sync.prefetch", { enabled: false });
  });

  it("names the conversations on screen only to a Mac that takes them (#1337)", async () => {
    const open = [{ sessionId: "session", tabId: "tab" }];
    const mac = (features: Record<string, number>) => vi.fn(async (method: string, params?: { enabled?: boolean }) => method === "sync.capabilities"
      ? { ok: true, value: features }
      : { ok: true, value: { enabled: params?.enabled } });
    // A Mac that refuses fields it does not know is not sent one.
    const older = mac({ transcript: 1, prefetch: 1 });
    expect(await hostApi(older).prefetch(true, [], open)).toBe(true);
    expect(older).toHaveBeenLastCalledWith("sync.prefetch", { enabled: true, known: [] });
    const newer = mac({ transcript: 1, prefetch: 1, prefetchOpen: 1 });
    expect(await hostApi(newer).prefetch(true, [], open)).toBe(true);
    expect(newer).toHaveBeenLastCalledWith("sync.prefetch", { enabled: true, known: [], open });
    // None open is named too, so a conversation just closed is prefetched (#1381).
    await hostApi(newer).prefetch(true, [], []);
    expect(newer).toHaveBeenLastCalledWith("sync.prefetch", { enabled: true, known: [], open: [] });
  });

  it("passes on only prefetched pages that are contiguous with the checkpoint they continue", () => {
    let emit: (event: { method: string; params?: unknown }) => void = () => {};
    const api = new HostApi({ request: vi.fn(), onEvent: (listener: typeof emit) => { emit = listener; return () => {}; } } as unknown as HostConnection);
    const seen: unknown[] = [];
    api.onPrefetched((prefetched) => seen.push(prefetched));
    const page = { events: [syncEvent(21)], cursor: cursor(21), reset: false, hasMore: false, hasEarlier: true };
    emit({ method: "session.prefetch", params: { sessionId: "session", tabId: "tab", after: cursor(20), page } });
    // Not contiguous, another conversation's events, and no checkpoint for a forward page: all dropped.
    emit({ method: "session.prefetch", params: { sessionId: "session", tabId: "tab", after: cursor(19), page } });
    emit({ method: "session.prefetch", params: { sessionId: "session", tabId: "other", after: cursor(20), page } });
    emit({ method: "session.prefetch", params: { sessionId: "session", tabId: "tab", after: null, page } });
    const reset = { ...page, reset: true };
    emit({ method: "session.prefetch", params: { sessionId: "session", tabId: "tab", after: null, page: reset } });
    expect(seen).toEqual([
      { sessionId: "session", tabId: "tab", after: cursor(20), page },
      { sessionId: "session", tabId: "tab", after: undefined, page: reset },
    ]);
  });
});

describe("mobile chat sends", () => {
  it("returns the created note instead of discarding the host result", async () => {
    const note = { id: "note-1", body: "hello", createdAt: 1, author: { userId: "user-1", displayName: "Paresh" } };
    const request = vi.fn().mockResolvedValue({ ok: true, value: { status: "sent", message: note } });

    await expect(hostApi(request).postNote("session-1", "hello")).resolves.toEqual({ sent: true, note });
  });

  it("preserves a host refusal for the Session screen", async () => {
    const request = vi.fn().mockResolvedValue({ ok: false, refusal: { code: "unavailable", message: "host identity is unavailable" } });

    await expect(hostApi(request).postNote("session-1", "hello")).resolves.toEqual({ sent: false, message: "host identity is unavailable" });
  });

  it("sends a message's text to the agent and preserves whether it was queued (#541)", async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, value: { status: "sent", queued: true } });

    await expect(hostApi(request).sendSession("tab-1", "hello")).resolves.toEqual({ sent: true, queued: true });
    expect(request).toHaveBeenCalledWith("session.send", { tabId: "tab-1", text: "hello" });
  });

  it("lists which tab a note was promoted to, keeping a note whose promotion it cannot read (#541)", async () => {
    const plain = { id: "plain", body: "hello", createdAt: 1, author: { userId: "user-1" } };
    const promoted = { ...plain, id: "promoted", createdAt: 2, promotedTo: [{ tabId: "tab-1", seq: 7 }, { tabId: "tab-2" }] };
    const unreadable = { ...plain, id: "unreadable", createdAt: 3, promotedTo: "tab-1" };
    const request = vi.fn().mockResolvedValue({ ok: true, value: { messages: [promoted, unreadable, plain] } });

    await expect(hostApi(request).listNotes("session-1")).resolves.toEqual([
      plain,
      { ...promoted, promotedTo: [{ tabId: "tab-1", seq: 7 }] },
      { ...plain, id: "unreadable", createdAt: 3 },
    ]);
  });

  it("forwards selected attachments with a session message", async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, value: { status: "sent", queued: false } });
    const attachment = { mediaType: "application/pdf", data: "cGRm", name: "brief.pdf" };

    await expect(hostApi(request).sendSession("tab-1", "", [attachment])).resolves.toEqual({ sent: true, queued: false });
    expect(request).toHaveBeenCalledWith("session.send", { tabId: "tab-1", text: "", attachments: [attachment] });
  });
});

describe("a draft's id (#675)", () => {
  const note = { id: "note-1", body: "hello", createdAt: 1, author: { userId: "user-1" } };
  // A Mac answering `sync.capabilities` with `capabilities`, and every send and note as sent.
  const mac = (capabilities: unknown) => vi.fn(async (method: string) => method === "sync.capabilities"
    ? capabilities
    : { ok: true, value: method === "chat.post" ? { status: "sent", message: note } : { status: "sent", queued: false } });
  // Older Macs refuse fields they do not know: one predating the id, and one predating capabilities.
  const older = [{ ok: true, value: { transcript: 1, conditionalLists: 1 } }, { ok: false, refusal: { code: "forbidden", message: "unsupported" } }];

  it("goes with a message for the agent only to a Mac that understands it", async () => {
    const current = mac({ ok: true, value: { transcript: 1, conditionalLists: 1, sendIds: 1 } });
    await expect(hostApi(current).sendSession("tab-1", "hello", [], "draft-1")).resolves.toEqual({ sent: true, queued: false });
    expect(current).toHaveBeenLastCalledWith("session.send", { tabId: "tab-1", text: "hello", clientMessageId: "draft-1" });
    for (const capabilities of older) {
      const request = mac(capabilities);
      await expect(hostApi(request).sendSession("tab-1", "hello", [], "draft-1")).resolves.toEqual({ sent: true, queued: false });
      expect(request).toHaveBeenLastCalledWith("session.send", { tabId: "tab-1", text: "hello" });
    }
  });

  it("goes with a worktree note only to a Mac that understands it", async () => {
    const current = mac({ ok: true, value: { sendIds: 1 } });
    await expect(hostApi(current).postNote("worktree", "hello", "draft-1")).resolves.toEqual({ sent: true, note });
    expect(current).toHaveBeenLastCalledWith("chat.post", { worktreeId: "worktree", body: "hello", clientMessageId: "draft-1" });
    for (const capabilities of older) {
      const request = mac(capabilities);
      await expect(hostApi(request).postNote("worktree", "hello", "draft-1")).resolves.toEqual({ sent: true, note });
      expect(request).toHaveBeenLastCalledWith("chat.post", { worktreeId: "worktree", body: "hello" });
    }
  });

  it("asks what the computer understands once per connection", async () => {
    const request = mac({ ok: true, value: { sendIds: 1 } });
    const api = hostApi(request);
    await api.sendSession("tab-1", "one", [], "draft-1");
    await api.postNote("worktree", "two", "draft-2");
    expect(request.mock.calls.filter(([method]) => method === "sync.capabilities")).toHaveLength(1);
    // A Mac updated while the phone was away is asked again after the reconnect.
    api.resetConnection();
    await api.sendSession("tab-1", "three", [], "draft-3");
    expect(request.mock.calls.filter(([method]) => method === "sync.capabilities")).toHaveLength(2);
  });

  // #730: an update replaces the Mac's runtime while the phone stays connected.
  it("asks again, and tells whoever shows a feature, when the computer says its runtime changed or after a reconnect", async () => {
    let event: (value: { method: string; params?: unknown }) => void = () => {};
    const request = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: { transcript: 1 } })
      .mockResolvedValueOnce({ ok: true, value: { transcript: 1, terminal: 1, sendIds: 1 } })
      .mockResolvedValue({ ok: true, value: { transcript: 1, terminal: 1, sendIds: 1, sessionCreate: 1 } });
    const api = new HostApi({ request, onEvent: (listener: typeof event) => { event = listener; return () => {}; } } as unknown as HostConnection);
    const changed = vi.fn();
    const stop = api.onFeaturesChanged(changed);
    expect((await api.features()).terminal).toBeUndefined();
    expect(await api.features()).toEqual({ transcript: 1 });
    event({ method: "sessions.changed" });
    expect(changed).not.toHaveBeenCalled();
    event({ method: "sync.capabilitiesChanged" });
    expect(changed).toHaveBeenCalledOnce();
    expect((await api.features()).terminal).toBe(1);
    api.resetConnection();
    expect(changed).toHaveBeenCalledTimes(2);
    expect((await api.features()).sessionCreate).toBe(1);
    stop();
    event({ method: "sync.capabilitiesChanged" });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.filter(([method]) => method === "sync.capabilities")).toHaveLength(3);
  });

  it("sends a draft's id only once the computer's runtime takes it", async () => {
    let event: (value: { method: string }) => void = () => {};
    const request = vi.fn(async (method: string, _params?: unknown) => method === "sync.capabilities"
      ? { ok: true, value: request.mock.calls.filter(([called]) => called === "sync.capabilities").length > 1 ? { sendIds: 1 } : {} }
      : { ok: true, value: { status: "sent", queued: false } });
    const api = new HostApi({ request, onEvent: (listener: typeof event) => { event = listener; return () => {}; } } as unknown as HostConnection);
    await api.sendSession("tab-1", "one", [], "draft-1");
    expect(request.mock.calls.find(([method]) => method === "session.send")?.[1]).not.toHaveProperty("clientMessageId");
    event({ method: "sync.capabilitiesChanged" });
    await api.sendSession("tab-1", "two", [], "draft-2");
    expect(request.mock.calls.filter(([method]) => method === "session.send")[1]?.[1]).toMatchObject({ clientMessageId: "draft-2" });
  });
});

// PRO-87
describe("the computer's name and unpairing", () => {
  it("asks the computer what it is called, and takes no answer from an older desktop", async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, value: { name: "Paresh’s Mac mini" } });
    await expect(hostApi(request).describe()).resolves.toBe("Paresh’s Mac mini");
    expect(request).toHaveBeenCalledWith("host.describe");
    // An older desktop refuses the method; one with no name answers null.
    await expect(hostApi(vi.fn().mockResolvedValue({ ok: false, refusal: { code: "forbidden", message: "no" } })).describe()).resolves.toBeNull();
    await expect(hostApi(vi.fn().mockResolvedValue({ ok: true, value: { name: null } })).describe()).resolves.toBeNull();
    await expect(hostApi(vi.fn().mockResolvedValue({ ok: true, value: { name: { evil: true } } })).describe()).resolves.toBeNull();
  });

  it("hears whether a TerminalX window runs there and the OS, and nothing of either from an older computer (PRO-359)", async () => {
    const answer = (value: unknown) => hostApi(vi.fn().mockResolvedValue({ ok: true, value })).describeHost();
    await expect(answer({ name: "build-01", hasWindow: false, platform: "linux" })).resolves.toEqual({ name: "build-01", hasWindow: false, platform: "linux" });
    await expect(answer({ name: "Paresh’s Mac mini" })).resolves.toEqual({ name: "Paresh’s Mac mini", hasWindow: null, platform: null });
    await expect(answer({ name: "x", hasWindow: "no", platform: "Linux\u0000; rm" })).resolves.toEqual({ name: "x", hasWindow: null, platform: null });
    await expect(hostApi(vi.fn().mockResolvedValue({ ok: false, refusal: { code: "forbidden", message: "no" } })).describeHost()).resolves.toBeNull();
  });

  it("reports whether the computer dropped this phone", async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, value: { forgotten: true } });
    await expect(hostApi(request).forgetPairing()).resolves.toBe(true);
    expect(request).toHaveBeenCalledWith("pairing.forget");
    await expect(hostApi(vi.fn().mockResolvedValue({ ok: false, refusal: { code: "forbidden", message: "no" } })).forgetPairing()).resolves.toBe(false);
  });
});

describe("conditional lists", () => {
  it("negotiates once, coalesces concurrent reads, and reuses unchanged notes", async () => {
    const note = { id: "n", body: "synthetic", createdAt: 1, author: { userId: "synthetic" } };
    const request = vi.fn()
      .mockResolvedValueOnce({ ok: true, value: { conditionalLists: 1 } })
      .mockResolvedValueOnce({ ok: true, value: { messages: [note], version: "v1" } })
      .mockResolvedValueOnce({ ok: true, value: { notModified: true, version: "v1" } });
    const api = hostApi(request);
    expect(await Promise.all([api.listNotes("session"), api.listNotes("session")])).toEqual([[note], [note]]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(await api.listNotes("session")).toEqual([note]);
    expect(request).toHaveBeenLastCalledWith("chat.list", { worktreeId: "session", limit: 100, version: "v1" });
  });

  it("renegotiates after reconnect and drops conditional versions on host switches", async () => {
    const request = vi.fn(async (method: string) => ({ ok: true, value: method === "sync.capabilities" ? { conditionalLists: 1 } : { sessions: [], version: "v1" } }));
    const api = hostApi(request);
    await api.summaries(); api.resetConnection(); await api.summaries();
    expect(request).toHaveBeenLastCalledWith("sessions.summaries", { version: "v1" });
    api.resetConnection(true); await api.summaries();
    expect(request).toHaveBeenLastCalledWith("sessions.summaries", {});
    expect(request.mock.calls.filter(([method]) => method === "sync.capabilities")).toHaveLength(3);
  });

  it("reads a tab's generated title, and summaries from older Macs without one", async () => {
    const tab = { id: "t", harness: "claude", status: "idle", title: "You are a worker in a run led" };
    const sessions = [
      { id: "new", title: "Tabs show the generated title", project: "TerminalX", worktree: "w", modified: "x", tabs: [{ ...tab, generatedTitle: "Tabs show the generated title" }] },
      { id: "old", title: "Older Mac", project: "TerminalX", worktree: "w", modified: "x", tabs: [tab] },
      { id: "none", title: "Nothing made yet", project: "TerminalX", worktree: "w", modified: "x", tabs: [{ ...tab, generatedTitle: null }] },
    ];
    const request = vi.fn(async (method: string) => method === "sync.capabilities"
      ? { ok: false, refusal: { code: "forbidden", message: "unsupported" } }
      : { ok: true, value: { sessions } });
    const summaries = await hostApi(request).summaries();
    expect(summaries?.map((summary) => [summary.id, summary.tabs[0].generatedTitle])).toEqual([
      ["new", "Tabs show the generated title"], ["old", undefined], ["none", null],
    ]);
  });

  it("never sends conditional fields to an older host", async () => {
    const request = vi.fn(async (method: string) => method === "sync.capabilities"
      ? { ok: false, refusal: { code: "forbidden", message: "unsupported" } }
      : { ok: true, value: { messages: [], version: "ignored" } });
    const api = hostApi(request);
    await api.listNotes("session"); await api.listNotes("session");
    expect(request).toHaveBeenLastCalledWith("chat.list", { worktreeId: "session", limit: 100 });
  });
});

describe("the terminal view's requests", () => {
  it("opens a tab's terminal on the computer, and says why when it cannot", async () => {
    const request = vi.fn().mockResolvedValueOnce({ ok: true, value: { opened: true } })
      .mockResolvedValueOnce({ ok: false, refusal: { code: "unavailable", message: "Wait for Codex to finish this turn, or interrupt it, before opening its terminal." } });
    const api = hostApi(request);
    await expect(api.openTerminal("worktree", "tab")).resolves.toEqual({ opened: true });
    expect(request).toHaveBeenLastCalledWith("terminal.open", { worktreeId: "worktree", tabId: "tab" });
    await expect(api.openTerminal("worktree", "tab")).resolves.toEqual({ opened: false, message: "Wait for Codex to finish this turn, or interrupt it, before opening its terminal." });
  });

  it("passes the computer's reason when typing is refused", async () => {
    const request = vi.fn().mockResolvedValueOnce({ ok: true, value: { accepted: true } })
      .mockResolvedValueOnce({ ok: false, refusal: { code: "unavailable", message: "Another mobile client or terminal instance owns this driver lease." } });
    const api = hostApi(request);
    await expect(api.queueInput("worktree", "tab", "ls\r")).resolves.toEqual({ accepted: true });
    expect(request).toHaveBeenLastCalledWith("steerLease.queueInput", { worktreeId: "worktree", tabId: "tab", text: "ls\r" });
    await expect(api.queueInput("worktree", "tab", "x")).resolves.toEqual({ accepted: false, message: "Another mobile client or terminal instance owns this driver lease." });
  });

  it("hands on the pane's size and the computer ending the view, and drops a size that is not one", () => {
    let deliver: (value: unknown) => void = () => {};
    const subscribe = vi.fn((_method: string, _params: unknown, listener: (value: unknown) => void) => { deliver = listener; return () => {}; });
    const api = new HostApi({ request: vi.fn(), subscribe, onEvent: () => () => {} } as unknown as HostConnection);
    const packets: unknown[] = [];
    api.subscribeTerminal("worktree", "tab", (packet) => packets.push(packet));
    expect(subscribe).toHaveBeenCalledWith("terminal.subscribe", expect.objectContaining({ worktreeId: "worktree", tabId: "tab", attachMode: "observe" }), expect.any(Function));
    deliver({ subscriptionId: "s", type: "scrollback", serialized: "\x1b[31mhi", cols: 120, rows: 40 });
    deliver({ type: "resized", cols: 100, rows: 30 });
    deliver({ type: "resized", cols: 0, rows: 30 });
    deliver({ type: "data", chunk: "more" });
    deliver({ type: "error", error: { code: "unavailable", message: "Terminal output is unavailable." } });
    expect(packets).toEqual([
      { type: "scrollback", serialized: "\x1b[31mhi", cols: 120, rows: 40 },
      { type: "resized", cols: 100, rows: 30 },
      { type: "resized" },
      { type: "data", chunk: "more" },
      { type: "error", message: "Terminal output is unavailable." },
    ]);
  });
});

it("clears a reminder on the host and preserves a refusal", async () => {
  const request = vi.fn().mockResolvedValue({ ok: true, value: null });
  await hostApi(request).markRead("session", "tab");
  expect(request).toHaveBeenCalledWith("session.markRead", { sessionId: "session", tabId: "tab" });
  request.mockResolvedValue({ ok: false, refusal: { message: "Device revoked" } });
  await expect(hostApi(request).markRead("session", "tab")).rejects.toThrow("Device revoked");
});

describe("answering an agent's question (#979)", () => {
  it("sends the answers as the desktop's card words them, and passes on the computer's refusal", async () => {
    const request = vi.fn().mockResolvedValue({ ok: true, value: { status: "answered" } });
    const api = hostApi(request);
    const answers = { "Which checks should run?": "Tests, Lint, format", "Which branch?": "release/1.0" };
    await expect(api.answerQuestions("session", "tab", "q1", answers)).resolves.toEqual({ answered: true });
    expect(request).toHaveBeenLastCalledWith("questions.respond", { sessionId: "session", tabId: "tab", requestId: "q1", answers });
    // Skip is an empty answer set.
    await api.answerQuestions("session", "tab", "q2", {});
    expect(request).toHaveBeenLastCalledWith("questions.respond", { sessionId: "session", tabId: "tab", requestId: "q2", answers: {} });

    // The Mac, or another device, answered first.
    request.mockResolvedValueOnce({ ok: false, refusal: { code: "unavailable", message: "internal: that question is no longer open" } });
    await expect(api.answerQuestions("session", "tab", "q3", answers)).resolves.toEqual({ answered: false, message: "internal: that question is no longer open" });
    request.mockResolvedValueOnce({ ok: true, value: {} });
    await expect(api.answerQuestions("session", "tab", "q3", answers)).resolves.toEqual({ answered: false, message: "The host did not answer this question." });
  });
});

// PRO-479: the bots, only from a Mac that names them; a person's answer goes as `bots.answer`.
describe("bots", () => {
  const overview = { bots: { revision: 1, bots: [{ id: "b1", name: "Atlas", roleTitle: "CTO", roleTemplateId: "cto" }], unreadable: 0 }, needsYou: { entries: [], counts: [] }, team: [] };
  const mac = (features: Record<string, number>, answer: (method: string, params: unknown) => unknown) => {
    const listeners = new Set<(event: { method: string }) => void>();
    const request = vi.fn(async (method: string, params?: unknown) => method === "sync.capabilities" ? { ok: true, value: features } : answer(method, params));
    const api = new HostApi({ request, onEvent: (listener: (event: { method: string }) => void) => { listeners.add(listener); return () => listeners.delete(listener); }, reassemblesFragments: async () => false } as unknown as HostConnection);
    return { api, request, emit: (method: string) => { for (const listener of listeners) listener({ method }); } };
  };

  it("reads nothing from a Mac that does not name bots", async () => {
    const { api, request } = mac({}, () => ({ ok: true, value: overview }));
    await expect(api.botsOverview()).resolves.toBeNull();
    await expect(api.answerBot("b1", 4, { answer: 0 }, "q1")).rejects.toThrow("Bots are off on this computer");
    expect(request.mock.calls.map(([method]) => method)).toEqual(["sync.capabilities"]);
  });

  it("reads the team and a bot's home, and refuses what it cannot read", async () => {
    const { api } = mac({ bots: 1 }, (method) => method === "bots.list" ? { ok: true, value: overview } : { ok: true, value: { bot: {} } });
    await expect(api.botsOverview()).resolves.toMatchObject({ bots: { bots: [{ id: "b1" }] } });
    await expect(api.botHome("b1")).rejects.toThrow("cannot read");
  });

  it("answers by index or in words, to the question shown, and passes the computer's refusal on", async () => {
    const { api, request } = mac({ bots: 1 }, (method, params) => {
      if ((params as { number?: number }).number === 9) return { ok: false, refusal: { code: "refused", message: "Atlas no longer asks this on item #9." } };
      return method === "bots.answer" ? { ok: true, value: { item: null, delivery: { sent: true } } } : { ok: true, value: null };
    });
    await expect(api.answerBot("b1", 4, { answer: 1 }, "q1")).resolves.toEqual({ item: null, delivery: { sent: true } });
    await expect(api.answerBot("b1", 4, { text: "File it" }, "q1")).rejects.toThrow("already answered");
    await api.answerBot("b1", 4, { text: "File it" }, "q2");
    await expect(api.answerBot("b1", 9, { answer: 0 }, "q1")).rejects.toThrow("no longer asks");
    await api.pauseBot("b1");
    await api.resumeBot("b1");
    await api.pauseAllBots();
    expect(request.mock.calls.filter(([method]) => method !== "sync.capabilities")).toEqual([
      ["bots.answer", { id: "b1", number: 4, answer: 1, question: "q1" }],
      ["bots.answer", { id: "b1", number: 4, text: "File it", question: "q2" }],
      ["bots.answer", { id: "b1", number: 9, answer: 0, question: "q1" }],
      ["bots.pause", { id: "b1" }],
      ["bots.resume", { id: "b1" }],
      ["bots.pauseAll", {}],
    ]);
  });

  it("tells what is on screen to read again when the computer says the bots changed", () => {
    const { api, emit } = mac({ bots: 1 }, () => ({ ok: true, value: null }));
    const heard = vi.fn();
    const stop = api.onBotsChanged(heard);
    emit("bots.changed");
    emit("sessions.changed");
    stop();
    emit("bots.changed");
    expect(heard).toHaveBeenCalledTimes(1);
  });
});

describe("pins on the computer (#1403)", () => {
  const mac = (features: Record<string, number>, answer: (method: string, params: unknown) => unknown) => vi.fn(async (method: string, params?: unknown) => method === "sync.capabilities"
    ? { ok: true, value: features }
    : answer(method, params));

  it("pins and unpins through a Mac that names pin, and says its refusal in its own words", async () => {
    const request = mac({ pin: 1 }, (_method, params) => (params as { sessionId?: string }).sessionId === "gone"
      ? { ok: false, refusal: { code: "internal", message: "This session is no longer on this computer." } }
      : { ok: true, value: { sessionId: "s1", pinned: true } });
    const api = hostApi(request);
    await expect(api.pins()).resolves.toBe(true);
    await expect(api.setPinned("s1", true)).resolves.toEqual({ done: true });
    expect(request).toHaveBeenCalledWith("sessions.pin", { sessionId: "s1", pinned: true });
    await expect(api.setPinned("gone", false)).resolves.toEqual({ done: false, message: "This session is no longer on this computer.", code: "internal" });
    await expect(api.setCloudPinned("org-1", "github.com/acme/web", true)).resolves.toEqual({ done: true });
    expect(request).toHaveBeenCalledWith("cloud.pin", { orgId: "org-1", identity: "github.com/acme/web", pinned: true });
  });

  it("reads the computer's cloud pins, keeping only lists of names, and asks an older Mac for none", async () => {
    const request = mac({ pin: 1 }, () => ({ ok: true, value: { orgs: { "org-1": ["github.com/acme/web", 7, ""], "org-2": "not a list", "org-3": [] } } }));
    await expect(hostApi(request).cloudPins()).resolves.toEqual({ "org-1": ["github.com/acme/web"] });
    const refused = mac({ pin: 1 }, () => ({ ok: false, refusal: { code: "internal", message: "Not now." } }));
    await expect(hostApi(refused).cloudPins()).resolves.toBeNull();
    const older = mac({ closeTab: 1 }, () => { throw new Error("an older Mac is never asked"); });
    const api = hostApi(older);
    await expect(api.pins()).resolves.toBe(false);
    await expect(api.cloudPins()).resolves.toEqual({});
    expect(older.mock.calls.map(([method]) => method)).toEqual(["sync.capabilities"]);
  });

  it("preserves exact cached SessionSummary[] reference when host answers notModified (P-46)", async () => {
    const summary = {
      id: "s1",
      title: "Fix perf",
      project: "Repo",
      worktree: "wt",
      modified: "2026-11-01T00:00:00Z",
      tabs: [{ id: "t1", harness: "claude", status: "idle" as const }],
    };
    let count = 0;
    const request = vi.fn(async (method: string) => {
      if (method === "sync.capabilities") return { ok: true, value: { conditionalLists: 1 } };
      count++;
      if (count === 1) return { ok: true, value: { sessions: [summary], version: "v1" } };
      return { ok: true, value: { notModified: true, version: "v1" } };
    });
    const api = hostApi(request);
    const first = await api.summaries();
    const second = await api.summaries();
    expect(first).not.toBeNull();
    expect(second).toBe(first);

    const status = await api.summariesWithStatus();
    expect(status.notModified).toBe(true);
    expect(status.sessions).toBe(first);
  });
});

describe("device scope and chat.promoteToAgent (PRO-627)", () => {
  it("reads and caches status.get deviceScope and clears cache on resetConnection", async () => {
    let scope: "driver" | "viewer" = "viewer";
    const request = vi.fn(async (method: string) => {
      if (method === "status.get") {
        return { ok: true, value: { protocolVersion: 2, product: "TerminalX", deviceScope: scope } };
      }
      return { ok: false, refusal: { code: "not_found", message: "unknown" } };
    });
    const api = hostApi(request);

    await expect(api.deviceScope()).resolves.toBe("viewer");
    await expect(api.canDrive()).resolves.toBe(false);
    expect(request).toHaveBeenCalledTimes(1);

    scope = "driver";
    api.resetConnection();
    await expect(api.status()).resolves.toEqual({ protocolVersion: 2, product: "TerminalX", deviceScope: "driver" });
    await expect(api.canDrive()).resolves.toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("promotes 1–20 unique notes to an agent tab with optional attachments and preserves viewer refusals", async () => {
    const request = vi.fn(async (_method: string, params?: Record<string, unknown>) => {
      if (params?.tabId === "viewer-tab") {
        return { ok: false, refusal: { code: "forbidden", message: "Method 'chat.promoteToAgent' is not available to this paired device" } };
      }
      return { ok: true, value: { status: "sent", queued: params?.tabId === "queued-tab" } };
    });
    const api = hostApi(request);

    // Client-side validation matches Rust bounds (1..=20 unique IDs) without hitting the wire.
    await expect(api.promoteNotes("s1", "t1", [])).resolves.toMatchObject({ sent: false, code: "invalid_params" });
    await expect(api.promoteNotes("s1", "t1", ["n1", "n1"])).resolves.toMatchObject({ sent: false, code: "invalid_params" });
    await expect(api.promoteNotes("s1", "t1", Array.from({ length: 21 }, (_, i) => `n${i}`))).resolves.toMatchObject({
      sent: false,
      code: "invalid_params",
    });
    expect(request).not.toHaveBeenCalled();

    // Valid promotion without attachments
    await expect(api.promoteNotes("s1", "t1", ["n1", "n2"])).resolves.toEqual({ sent: true, queued: false });
    expect(request).toHaveBeenLastCalledWith("chat.promoteToAgent", {
      worktreeId: "s1",
      tabId: "t1",
      messageIds: ["n1", "n2"],
    });

    // Valid promotion with attachments and queued reply
    const attachment = { mediaType: "image/png", data: "AAAA", name: "shot.png" };
    await expect(api.promoteNotes("s1", "queued-tab", ["n3"], [attachment])).resolves.toEqual({ sent: true, queued: true });
    expect(request).toHaveBeenLastCalledWith("chat.promoteToAgent", {
      worktreeId: "s1",
      tabId: "queued-tab",
      messageIds: ["n3"],
      attachments: [attachment],
    });

    // Viewer refusal preserves `forbidden` code
    await expect(api.promoteNotes("s1", "viewer-tab", ["n1"])).resolves.toEqual({
      sent: false,
      code: "forbidden",
      message: "Method 'chat.promoteToAgent' is not available to this paired device",
    });
  });

  it("notifies onNotesChanged listeners when chat.changed arrives", () => {
    const listeners = new Set<(event: { method: string; params?: unknown }) => void>();
    const api = new HostApi({
      request: vi.fn(),
      onEvent: (listener: (event: { method: string; params?: unknown }) => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      reassemblesFragments: async () => false,
    } as unknown as HostConnection);
    const seen: string[] = [];
    const unsubscribe = api.onNotesChanged((sessionId) => seen.push(sessionId));
    for (const listener of listeners) listener({ method: "chat.changed", params: { worktreeId: "session-42" } });
    for (const listener of listeners) listener({ method: "chat.changed", params: {} });
    unsubscribe();
    for (const listener of listeners) listener({ method: "chat.changed", params: { worktreeId: "session-99" } });
    expect(seen).toEqual(["session-42"]);
  });
});

describe("Phase 1 Phone RPC HostApi wire contract (PRO-629, PRO-630, PRO-631, PRO-633)", () => {
  it("detects all 4 Phase 1 capability flags and gates includeArchived / projectId on sessionLifecycle", async () => {
    const oldRequest = vi.fn(async (method: string) => {
      if (method === "sync.capabilities") return { ok: true, value: { sessionCreate: 1 } };
      if (method === "sessions.summaries") return { ok: true, value: { sessions: [] } };
      if (method === "sessions.options") {
        return { ok: true, value: { projects: [], agents: [], modes: [], defaultMode: "default", nativeCodex: false } };
      }
      return { ok: true, value: {} };
    });
    const oldApi = hostApi(oldRequest);
    await expect(oldApi.hasSessionLifecycle()).resolves.toBe(false);
    await expect(oldApi.hasComposerExtras()).resolves.toBe(false);
    await expect(oldApi.hasTranscriptTools()).resolves.toBe(false);
    await expect(oldApi.hasShellTerminals()).resolves.toBe(false);
    // Older host never receives unknown `includeArchived` or `projectId` fields.
    await oldApi.summaries({ includeArchived: true });
    expect(oldRequest).toHaveBeenLastCalledWith("sessions.summaries", {});
    await oldApi.newSessionOptions("proj-1");
    expect(oldRequest).toHaveBeenLastCalledWith("sessions.options");

    const newRequest = vi.fn(async (method: string) => {
      if (method === "sync.capabilities") {
        return { ok: true, value: { sessionCreate: 1, sessionLifecycle: 1, composerExtras: 1, transcriptTools: 1, shellTerminals: 1 } };
      }
      if (method === "sessions.summaries") return { ok: true, value: { sessions: [] } };
      if (method === "sessions.options") {
        return { ok: true, value: { projects: [], agents: [], modes: [], defaultMode: "default", nativeCodex: false } };
      }
      return { ok: true, value: {} };
    });
    const newApi = hostApi(newRequest);
    await expect(newApi.hasSessionLifecycle()).resolves.toBe(true);
    await expect(newApi.hasComposerExtras()).resolves.toBe(true);
    await expect(newApi.hasTranscriptTools()).resolves.toBe(true);
    await expect(newApi.hasShellTerminals()).resolves.toBe(true);
    await newApi.summaries({ includeArchived: true });
    expect(newRequest).toHaveBeenLastCalledWith("sessions.summaries", { includeArchived: true });
    await newApi.newSessionOptions("proj-1");
    expect(newRequest).toHaveBeenLastCalledWith("sessions.options", { projectId: "proj-1" });
  });

  it("matches PRO-629 session & tab lifecycle request/response schemas 1:1", async () => {
    const tab = { id: "t2", title: "Review", harness: "claude", model: "claude-opus-4-6", effort: "high", permissionMode: "plan", status: "idle", modified: "2026-12-11T10:00:00Z" };
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      switch (method) {
        case "sessions.rename": return { ok: true, value: { sessionId: params?.sessionId, title: params?.title } };
        case "sessions.setStatus": return { ok: true, value: { sessionId: params?.sessionId, manualStatus: params?.manualStatus } };
        case "sessions.setArchived": return { ok: true, value: { sessionId: params?.sessionId, archived: params?.archived } };
        case "sessions.deletePreflight": return { ok: true, value: { sessionId: params?.sessionId, unpushedCommits: 2, openPrUrl: "https://github.com/o/r/pull/1", dirtyFiles: 1, isWorktree: true, scratchFiles: 2 } };
        case "sessions.delete": return { ok: true, value: { sessionId: params?.sessionId, deleted: true } };
        case "session.renameTab": return { ok: true, value: { sessionId: params?.sessionId, tabId: params?.tabId, title: params?.title } };
        case "session.reopenTab": return { ok: true, value: { sessionId: params?.sessionId, tab } };
        case "session.addTab": return { ok: true, value: { sessionId: params?.sessionId, tab } };
        default: return { ok: false, refusal: { code: "unknown", message: method } };
      }
    });
    const api = hostApi(request);

    // Client-side trim/length check on renameSession (1..=200 chars).
    await expect(api.renameSession("s1", "   ")).resolves.toMatchObject({ done: false, code: "invalid_params" });
    await expect(api.renameSession("s1", "x".repeat(201))).resolves.toMatchObject({ done: false, code: "invalid_params" });
    expect(request).not.toHaveBeenCalled();

    await expect(api.renameSession("s1", "  Auth fix  ")).resolves.toEqual({ done: true, sessionId: "s1", title: "Auth fix" });
    expect(request).toHaveBeenLastCalledWith("sessions.rename", { sessionId: "s1", title: "Auth fix" });

    await expect(api.setSessionStatus("s1", "in_progress")).resolves.toEqual({ done: true, sessionId: "s1", manualStatus: "in_progress" });
    await expect(api.setSessionArchived("s1", true)).resolves.toEqual({ done: true, sessionId: "s1", archived: true });
    await expect(api.deleteSessionPreflight("s1")).resolves.toEqual({
      ok: true,
      preflight: { sessionId: "s1", unpushedCommits: 2, openPrUrl: "https://github.com/o/r/pull/1", dirtyFiles: 1, isWorktree: true, scratchFiles: 2 },
    });
    await expect(api.deleteSession("s1")).resolves.toEqual({ done: true, sessionId: "s1", deleted: true });
    expect(request).toHaveBeenLastCalledWith("sessions.delete", { sessionId: "s1" });
    await expect(api.deleteSession("s1", { confirmDirty: true })).resolves.toEqual({ done: true, sessionId: "s1", deleted: true });
    expect(request).toHaveBeenLastCalledWith("sessions.delete", { sessionId: "s1", confirmDirty: true });
    await expect(api.renameTab("s1", "t1", null)).resolves.toEqual({ done: true, sessionId: "s1", tabId: "t1", title: null });
    await expect(api.reopenTab("s1", "t2")).resolves.toEqual({ done: true, sessionId: "s1", tab });
    await expect(api.addTab("s1", { harness: "claude", model: "claude-opus-4-6" })).resolves.toEqual({ done: true, sessionId: "s1", tab });
    expect(request).toHaveBeenLastCalledWith("session.addTab", { sessionId: "s1", harness: "claude", model: "claude-opus-4-6" });
  });

  it("matches PRO-630 rich composer RPC schemas 1:1", async () => {
    const queue = { seq: 4, held: { items: [], paused: false, sending: null, next: null, error: null }, phone: [] };
    const snippet = { id: "sn-1", name: "Review", keyword: "review", body: "Check {{file}}", scope: "personal", readOnly: false, createdAt: "2026-12-11", updatedAt: "2026-12-11" };
    const slot = { slot: 1, agent: "claude", model: "claude-opus-4-6", effort: "high", fast: true };
    const request = vi.fn(async (method: string) => {
      switch (method) {
        case "session.files": return { ok: true, value: { files: [{ path: "src/index.ts", name: "index.ts", score: 90 }] } };
        case "session.commands": return { ok: true, value: { harness: "claude", commands: [{ name: "plan", description: "Plan mode", source: "builtin" }], subagents: [{ name: "qa", description: "QA bot", source: "user" }] } };
        case "snippets.list": return { ok: true, value: { snippets: [snippet] } };
        case "snippets.save": return { ok: true, value: { snippet } };
        case "snippets.delete": return { ok: true, value: { id: "sn-1", deleted: true } };
        case "models.loadouts": return { ok: true, value: { slots: [slot, null, null, null, null] } };
        case "session.cancelQueued": return { ok: true, value: { cancelled: true, queue } };
        case "session.editQueued": return { ok: true, value: { edited: true, queue } };
        case "session.sendQueuedNow": return { ok: true, value: { queued: false, queue } };
        case "session.setFastMode": return { ok: true, value: { sessionId: "s1", tabId: "t1", enabled: true, fastMode: true, requestedFastMode: null } };
        default: return { ok: false, refusal: { code: "unknown", message: method } };
      }
    });
    const api = hostApi(request);

    await expect(api.sessionFiles("s1", { query: "idx", limit: 250 })).resolves.toEqual([{ path: "src/index.ts", name: "index.ts", score: 90 }]);
    expect(request).toHaveBeenLastCalledWith("session.files", { sessionId: "s1", query: "idx", limit: 100 });
    await expect(api.sessionCommands("s1", { tabId: "t1", harness: "claude" })).resolves.toEqual({
      harness: "claude",
      commands: [{ name: "plan", description: "Plan mode", source: "builtin" }],
      subagents: [{ name: "qa", description: "QA bot", source: "user" }],
    });
    await expect(api.listSnippets()).resolves.toEqual([snippet]);
    await expect(api.saveSnippet({ name: "Review", keyword: "review", body: "Check {{file}}" })).resolves.toEqual({ saved: true, snippet });
    await expect(api.deleteSnippet("sn-1")).resolves.toEqual({ done: true });
    await expect(api.modelLoadouts()).resolves.toEqual([slot, null, null, null, null]);
    await expect(api.cancelQueuedMessage("s1", "t1", "q1")).resolves.toEqual({ done: true, queue });
    await expect(api.editQueuedMessage("s1", "t1", "q1", "hi")).resolves.toEqual({ done: true, queue });
    await expect(api.sendQueuedMessageNow("s1", "t1", "q1")).resolves.toEqual({ done: true, queued: false, queue });
    await expect(api.setFastMode("s1", "t1", true)).resolves.toEqual({
      done: true,
      sessionId: "s1",
      tabId: "t1",
      enabled: true,
      fastMode: true,
      requestedFastMode: null,
    });
  });

  it("matches PRO-631 transcript tools & PRO-633 shell terminal RPC schemas 1:1", async () => {
    const cp = { seq: 10, number: 2, reviewed: false, undone: false, restored: false, canRestoreUndo: false, fileCount: 1, files: [{ path: "a.ts", status: "modified", additions: 3, deletions: 1 }], expiresIn: 5, unavailableReason: null };
    const shell = { tabId: "sh-1", title: "zsh", shell: "zsh", cols: 80, rows: 24, running: true, exitCode: null };
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      switch (method) {
        case "session.checkpoints": return { ok: true, value: { checkpoints: [cp] } };
        case "session.mediaPreview": return { ok: true, value: { path: "img.png", mediaType: "image/png", sizeBytes: 128, data: "AAAA" } };
        case "sideQuestion.ask": return { ok: true, value: { requestId: "sq-1", answer: "42", harness: "claude", model: "haiku", durationMs: 90 } };
        case "sideQuestion.cancel": return { ok: true, value: { requestId: "sq-1", cancelled: true } };
        case "session.undoTurn": return { ok: true, value: { overlap: [], token: "tok", undone: true, canRestoreUndo: true } };
        case "session.keepTurn": return { ok: true, value: { sessionId: "s1", tabId: "t1", seq: 10, reviewed: true } };
        case "session.restoreUndo": return { ok: true, value: { overlap: [], token: "tok2", restored: true } };
        case "session.previewReset": return { ok: true, value: { canRevertFiles: true, unavailableReason: null, files: [], overlap: [], overlapToken: null, isRunning: false, rewindStrategy: "nativeJsonl" } };
        case "session.resetChat": return { ok: true, value: { reset: true, warning: null } };
        case "session.fork": return { ok: true, value: { sessionId: "s2", tabId: "t2", title: "Fork", into: "session", note: null } };
        case "pty.list": return { ok: true, value: { sessionId: "s1", tabs: [shell] } };
        case "pty.spawn": return { ok: true, value: { sessionId: "s1", tab: shell } };
        case "pty.resize": return { ok: true, value: { sessionId: "s1", tabId: params?.tabId, cols: params?.cols, rows: params?.rows } };
        case "pty.rename": return { ok: true, value: { sessionId: "s1", tabId: params?.tabId, title: params?.title } };
        case "pty.kill": return { ok: true, value: { sessionId: "s1", tabId: params?.tabId, killed: true } };
        default: return { ok: false, refusal: { code: "unknown", message: method } };
      }
    });
    const api = hostApi(request);

    await expect(api.turnCheckpoints("s1", "t1")).resolves.toEqual([cp]);
    await expect(api.mediaPreview("s1", "img.png")).resolves.toEqual({
      ok: true,
      path: "img.png",
      mediaType: "image/png",
      sizeBytes: 128,
      data: "AAAA",
      uri: "data:image/png;base64,AAAA",
    });

    // Chunked media preview and prompt image responses reassemble across multiple offsets without size limits.
    const chunkedRequest = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.mediaPreview") {
        if (params?.offset === undefined) {
          return { ok: true, value: { path: "big.mp4", mediaType: "video/mp4", sizeBytes: 6, offset: 0, nextOffset: 3, hasMore: true, data: "QUJD" } };
        }
        return { ok: true, value: { path: "big.mp4", mediaType: "video/mp4", sizeBytes: 6, offset: 3, nextOffset: 6, hasMore: false, data: "REVG" } };
      }
      if (method === "session.image") {
        if (params?.offset === undefined) {
          return { ok: true, value: { mediaType: "image/png", sizeBytes: 6, offset: 0, nextOffset: 3, hasMore: true, data: "QUJD" } };
        }
        return { ok: true, value: { mediaType: "image/png", sizeBytes: 6, offset: 3, nextOffset: 6, hasMore: false, data: "REVG" } };
      }
      return { ok: false, refusal: { code: "unknown", message: method } };
    });
    const chunkedApi = hostApi(chunkedRequest);
    await expect(chunkedApi.mediaPreview("s1", "big.mp4")).resolves.toEqual({
      ok: true,
      path: "big.mp4",
      mediaType: "video/mp4",
      sizeBytes: 6,
      data: "QUJDREVG",
      uri: "data:video/mp4;base64,QUJDREVG",
    });
    expect(chunkedRequest).toHaveBeenNthCalledWith(1, "session.mediaPreview", { sessionId: "s1", path: "big.mp4" });
    expect(chunkedRequest).toHaveBeenNthCalledWith(2, "session.mediaPreview", { sessionId: "s1", path: "big.mp4", offset: 3 });

    await expect(chunkedApi.promptImage("s1", "t1", "/att/large.png")).resolves.toEqual({
      uri: "data:image/png;base64,QUJDREVG",
    });
    await expect(api.askSideQuestion({ sessionId: "s1", tabId: "t1", question: "What?", requestId: "sq-1" })).resolves.toEqual({
      ok: true,
      response: { requestId: "sq-1", answer: "42", harness: "claude", model: "haiku", durationMs: 90 },
    });
    await expect(api.cancelSideQuestion("sq-1")).resolves.toEqual({ done: true });
    await expect(api.undoTurn("s1", "t1", 10)).resolves.toEqual({ ok: true, overlap: [], token: "tok", undone: true, canRestoreUndo: true });
    await expect(api.keepTurn("s1", "t1", 10)).resolves.toEqual({ done: true });
    await expect(api.restoreUndo("s1", "t1", 10)).resolves.toEqual({ ok: true, overlap: [], token: "tok2", restored: true });
    await expect(api.previewResetChat("s1", "t1", 10, "beforeTurn")).resolves.toMatchObject({ ok: true, preview: { rewindStrategy: "nativeJsonl" } });
    await expect(api.resetChat("s1", "t1", { endSeq: 10, resetFiles: false })).resolves.toEqual({ done: true, reset: true, warning: null });
    await expect(api.forkSession("s1", "t1", "session", 10)).resolves.toEqual({ done: true, sessionId: "s2", tabId: "t2", title: "Fork", into: "session", note: null });

    await expect(api.listShellTerminals("s1")).resolves.toEqual([shell]);
    await expect(api.spawnShellTerminal("s1", { cols: 10, rows: 200 })).resolves.toEqual({ done: true, sessionId: "s1", tab: shell });
    expect(request).toHaveBeenLastCalledWith("pty.spawn", { sessionId: "s1", cols: 20, rows: 120 });
    await expect(api.resizeShellTerminal("s1", "sh-1", 400, 1, { allowSharedResize: true })).resolves.toEqual({
      done: true,
      sessionId: "s1",
      tabId: "sh-1",
      cols: 300,
      rows: 5,
    });
    await expect(api.renameShellTerminal("s1", "sh-1", "  build  ")).resolves.toEqual({
      done: true,
      sessionId: "s1",
      tabId: "sh-1",
      title: "build",
    });
    await expect(api.renameShellTerminal("s1", "sh-1", "   ")).resolves.toMatchObject({ done: false, code: "invalid_params" });
    await expect(api.killShellTerminal("s1", "sh-1")).resolves.toEqual({ done: true });
  });

  it("supports allowDocuments in mediaPreview with legacy fallback and chunked artifactsGet reassembly", async () => {
    const docRequest = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.mediaPreview" && params?.allowDocuments === true) {
        return { ok: true, value: { path: "docs/report.pdf", mediaType: "application/pdf", sizeBytes: 4, data: "JVBERg==" } };
      }
      return { ok: false, refusal: { code: "unknown", message: method } };
    });
    const docApi = hostApi(docRequest);
    await expect(docApi.mediaPreview("s1", "docs/report.pdf", { allowDocuments: true })).resolves.toEqual({
      ok: true,
      path: "docs/report.pdf",
      mediaType: "application/pdf",
      sizeBytes: 4,
      data: "JVBERg==",
      uri: "data:application/pdf;base64,JVBERg==",
    });

    // Legacy host rejecting unknown field `allowDocuments` triggers a clean retry without it.
    const legacyDocRequest = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "session.mediaPreview" && "allowDocuments" in (params ?? {})) {
        return { ok: false, refusal: { code: "invalid_params", message: "unknown field `allowDocuments`" } };
      }
      if (method === "session.mediaPreview") {
        return { ok: true, value: { path: "img.png", mediaType: "image/png", sizeBytes: 3, data: "QUJD" } };
      }
      return { ok: false, refusal: { code: "unknown", message: method } };
    });
    const legacyDocApi = hostApi(legacyDocRequest);
    await expect(legacyDocApi.mediaPreview("s1", "img.png", { allowDocuments: true })).resolves.toMatchObject({
      ok: true,
      path: "img.png",
      mediaType: "image/png",
    });
    expect(legacyDocRequest).toHaveBeenCalledTimes(2);
    expect(legacyDocRequest).toHaveBeenNthCalledWith(2, "session.mediaPreview", { sessionId: "s1", path: "img.png" });

    // Chunked binary `artifacts.get` reassembles across offsets.
    const artifactBase = {
      sessionId: "s1",
      id: "art-1",
      slug: "demo-video",
      title: "Demo video",
      version: 1,
      latestVersion: 1,
      kind: "video" as const,
      contentType: "video/mp4",
      filename: "demo.mp4",
      relativePath: "demo.mp4",
      sizeBytes: 6,
      createdAt: "2026-12-27T00:00:00Z",
      truncated: false,
      inlineLimitBytes: 512 * 1024,
      text: null,
      sandboxCsp: null,
    };
    const chunkedArtRequest = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "artifacts.get") {
        if (!params?.chunked) {
          return { ok: true, value: { ...artifactBase, truncated: true, dataBase64: null } };
        }
        if (params?.offset === 0) {
          return { ok: true, value: { ...artifactBase, offset: 0, nextOffset: 3, hasMore: true, dataBase64: "QUJD" } };
        }
        return { ok: true, value: { ...artifactBase, offset: 3, nextOffset: 6, hasMore: false, dataBase64: "REVG" } };
      }
      return { ok: false, refusal: { code: "unknown", message: method } };
    });
    const chunkedArtApi = hostApi(chunkedArtRequest);
    await expect(chunkedArtApi.artifactsGet({ sessionId: "s1", slug: "demo-video" })).resolves.toEqual({
      ...artifactBase,
      dataBase64: "QUJDREVG",
    });
    expect(chunkedArtRequest).toHaveBeenNthCalledWith(1, "artifacts.get", { sessionId: "s1", slug: "demo-video" });
    expect(chunkedArtRequest).toHaveBeenNthCalledWith(2, "artifacts.get", { sessionId: "s1", slug: "demo-video", chunked: true, offset: 0 });
    expect(chunkedArtRequest).toHaveBeenNthCalledWith(3, "artifacts.get", { sessionId: "s1", slug: "demo-video", version: 1, chunked: true, offset: 3 });

    // Chunked text `artifacts.get` reassembles markdown text chunks when requested with `chunked: true`.
    const textArtRequest = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "artifacts.get") {
        const textBase = { ...artifactBase, kind: "markdown" as const, contentType: "text/markdown", filename: "notes.md", relativePath: "notes.md", dataBase64: null };
        if (params?.offset === undefined) {
          return { ok: true, value: { ...textBase, offset: 0, nextOffset: 6, hasMore: true, text: "# Plan" } };
        }
        return { ok: true, value: { ...textBase, offset: 6, nextOffset: 12, hasMore: false, text: "\nDone." } };
      }
      return { ok: false, refusal: { code: "unknown", message: method } };
    });
    await expect(hostApi(textArtRequest).artifactsGet({ sessionId: "s1", slug: "notes", chunked: true })).resolves.toMatchObject({
      text: "# Plan\nDone.",
      truncated: false,
      dataBase64: null,
    });

    // Older host rejecting `chunked` falls back cleanly (both on explicit `chunked: true` and on truncated auto-upgrade).
    const legacyArtRequest = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "artifacts.get" && "chunked" in (params ?? {})) {
        return { ok: false, refusal: { code: "invalid_params", message: "unknown field `chunked`" } };
      }
      if (method === "artifacts.get") {
        return { ok: true, value: { ...artifactBase, kind: "text", contentType: "text/plain", text: "legacy", dataBase64: null } };
      }
      return { ok: false, refusal: { code: "unknown", message: method } };
    });
    await expect(hostApi(legacyArtRequest).artifactsGet({ sessionId: "s1", slug: "old-doc", version: 1, chunked: true })).resolves.toMatchObject({
      text: "legacy",
    });
    expect(legacyArtRequest).toHaveBeenCalledTimes(2);
    expect(legacyArtRequest).toHaveBeenNthCalledWith(2, "artifacts.get", { sessionId: "s1", slug: "old-doc", version: 1 });

    // Older host returning `truncated: true` and rejecting upgraded `chunked: true` keeps the truncated response gracefully.
    const legacyTruncatedRequest = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "artifacts.get" && "chunked" in (params ?? {})) {
        return { ok: false, refusal: { code: "invalid_params", message: "unknown field `chunked`" } };
      }
      if (method === "artifacts.get") {
        return { ok: true, value: { ...artifactBase, kind: "text", contentType: "text/plain", truncated: true, text: null, dataBase64: null } };
      }
      return { ok: false, refusal: { code: "unknown", message: method } };
    });
    await expect(hostApi(legacyTruncatedRequest).artifactsGet({ sessionId: "s1", slug: "huge-doc" })).resolves.toMatchObject({
      truncated: true,
      text: null,
    });
    expect(legacyTruncatedRequest).toHaveBeenCalledTimes(2);
  });

  it("writes plain native Uint8Array chunks to expo-file-system handles instead of polyfilled Buffers", async () => {
    const written: Uint8Array[] = [];
    vi.resetModules();
    vi.doMock("expo-file-system", () => ({
      Paths: { cache: "file:///cache" },
      File: class MockFile {
        uri: string;
        exists = true;
        constructor(dir: string, name: string) {
          this.uri = `${dir}/${name}`;
        }
        create() {}
        open() {
          return {
            writeBytes: async (chunk: Uint8Array) => {
              written.push(chunk);
            },
            close: () => {},
          };
        }
        delete() {
          this.exists = false;
        }
      },
    }));
    try {
      const { HostApi: FreshHostApi } = await import("./host-api");
      const req = vi.fn(async (method: string, params?: Record<string, unknown>) => {
        if (method === "session.mediaPreview" && params?.path === "clip.mp4") {
          return { ok: true, value: { path: "clip.mp4", mediaType: "video/mp4", sizeBytes: 3, data: "QUJD" } };
        }
        if (method === "session.mediaPreview" && params?.path === "big.mp4") {
          if (params.offset === undefined) {
            return { ok: true, value: { path: "big.mp4", mediaType: "video/mp4", sizeBytes: 6, offset: 0, nextOffset: 3, hasMore: true, data: "QUJD" } };
          }
          return { ok: true, value: { path: "big.mp4", mediaType: "video/mp4", sizeBytes: 6, offset: 3, nextOffset: 6, hasMore: false, data: "REVG" } };
        }
        return { ok: false, refusal: { code: "unknown", message: method } };
      });
      const freshApi = new FreshHostApi({ request: req, onEvent: () => () => {}, reassemblesFragments: async () => false } as unknown as HostConnection);
      const single = await freshApi.mediaPreview("s1", "clip.mp4");
      const chunked = await freshApi.mediaPreview("s1", "big.mp4");
      expect(single.ok && single.uri).toMatch(/^file:\/\/\/cache\/media-.*\.mp4$/);
      expect(chunked.ok && chunked.uri).toMatch(/^file:\/\/\/cache\/media-.*\.mp4$/);
      expect(written.length).toBe(3);
      for (const chunk of written) {
        expect(Object.getPrototypeOf(chunk)).toBe(Uint8Array.prototype);
        expect(chunk.byteOffset).toBe(0);
        expect(chunk.byteLength).toBe(chunk.buffer.byteLength);
      }
    } finally {
      vi.doUnmock("expo-file-system");
      vi.resetModules();
    }
  });
});
