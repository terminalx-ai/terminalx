import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Profiler, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@/types/events";
import type { SessionEntry } from "@/types/session";
import type { SessionBackend } from "@/lib/sessionBackend";

const spy = vi.hoisted(() => ({
  invoke: vi.fn(),
  views: { views: {} as Record<string, string>, errors: {}, info: {}, switching: {}, waiting: {} },
  turnBlockRenders: new Map<string, number>(),
  composerRenders: 0,
  composerPropRefs: {
    onStop: new Set<unknown>(),
    onSetModel: new Set<unknown>(),
    onSend: new Set<unknown>(),
  },
  editMessageRefs: new Set<unknown>(),
  editPromptRefs: new Set<unknown>(),
  sanitizeUniqueObjects: new Set<unknown>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: spy.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@/lib/changes", () => ({ changeRange: () => ({}), useChanges: () => ({ files: [] }) }));
vi.mock("@/lib/tabViews", () => ({
  useTabViews: () => spy.views,
  isPtyFirst: () => false,
  startTabAgent: vi.fn(),
  terminalPaneId: (id: string) => id,
  clearTabViewError: vi.fn(),
  forgetTabView: vi.fn(),
  forgetClosedTabViews: vi.fn(),
  leaveTerminalView: vi.fn(),
}));
vi.mock("@/components/raccoon/Raccoon", () => ({ Raccoon: () => null, RaccoonRunner: () => null, RaccoonScene: () => null }));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: () => null }));
vi.mock("@/components/chat/Dictation", () => ({
  DictationStatus: () => null,
  MicButton: () => null,
  useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, toggle: vi.fn(), prepareSend: vi.fn(() => vi.fn()) }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("@/components/session/ContinuationDialog", () => ({ ContinuationDialog: () => null }));

// DisclosureScope renders once inside TurnBlock's memo body, so counting its
// renders measures TurnBlock re-renders without altering React.memo semantics.
vi.mock("@/components/chat/disclosures", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/components/chat/disclosures")>();
  const OrigScope = real.DisclosureScope;
  return {
    ...real,
    DisclosureScope: (props: { value: string; children?: ReactNode }) => {
      spy.turnBlockRenders.set(props.value, (spy.turnBlockRenders.get(props.value) ?? 0) + 1);
      return <OrigScope {...props} />;
    },
  };
});

vi.mock("@/components/chat/Composer", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/components/chat/Composer")>();
  return {
    ...real,
    Composer: (props: Parameters<typeof real.Composer>[0]) => {
      spy.composerRenders++;
      spy.composerPropRefs.onStop.add(props.onStop);
      spy.composerPropRefs.onSetModel.add(props.onSetModel);
      spy.composerPropRefs.onSend.add(props.onSend);
      return real.Composer(props);
    },
  };
});

vi.mock("@/components/chat/remoteTurn", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/components/chat/remoteTurn")>();
  return {
    ...real,
    sanitizeRemoteTurn: (turn: Parameters<typeof real.sanitizeRemoteTurn>[0]) => {
      const out = real.sanitizeRemoteTurn(turn);
      if (out !== turn) spy.sanitizeUniqueObjects.add(out);
      return out;
    },
  };
});

vi.mock("@/components/chat/Chat", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/components/chat/Chat")>();
  const OrigChat = real.Chat;
  return {
    ...real,
    Chat: (props: Parameters<typeof OrigChat>[0]) => {
      if (props.onEditMessage) spy.editMessageRefs.add(props.onEditMessage);
      if (props.onEditPrompt) spy.editPromptRefs.add(props.onEditPrompt);
      return <OrigChat {...props} />;
    },
  };
});

import { TabView } from "@/components/session/TabView";
import { TooltipProvider } from "@/components/ui/tooltip";
import { upsertSession, useSessionStore } from "@/lib/sessions";
import { applyEvent, dropTabLog, replaceTabEvents } from "@/lib/agentEvents";
import { localSessionBackend } from "@/lib/sessionBackend";

class QuietResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

let rafCallbacks: FrameRequestCallback[] = [];
let rafId = 0;

function flushRaf() {
  const pending = rafCallbacks;
  rafCallbacks = [];
  for (const cb of pending) cb(performance.now());
}

function resetSpies() {
  spy.turnBlockRenders.clear();
  spy.composerRenders = 0;
  spy.composerPropRefs.onStop.clear();
  spy.composerPropRefs.onSetModel.clear();
  spy.composerPropRefs.onSend.clear();
  spy.editMessageRefs.clear();
  spy.editPromptRefs.clear();
  spy.sanitizeUniqueObjects.clear();
}

function makeSettledHistory(sessionId: string, tabId: string, settledTurns: number, withRemoteAttachment: boolean): AgentEvent[] {
  const events: AgentEvent[] = [];
  let seq = 0;
  const baseMs = Date.UTC(2026, 11, 1, 10, 0, 0);
  const push = (payload: AgentEvent["payload"]) => {
    seq += 1;
    events.push({
      id: `h-${sessionId}-${seq}`,
      sessionId,
      tabId,
      harness: "claude",
      seq,
      ts: new Date(baseMs + seq * 1000).toISOString(),
      payload,
    });
  };
  for (let t = 0; t < settledTurns; t++) {
    push({
      type: "user_message",
      text: `Settled prompt #${t}`,
      queued: false,
      ...(withRemoteAttachment
        ? { files: [{ path: `/remote/vm/spec-${t}.md`, name: `spec-${t}.md`, size: 1024 }] }
        : {}),
    });
    push({
      type: "assistant_text",
      text: `Completed settled turn #${t}.`,
    });
    push({
      type: "turn_completed",
      status: "ok",
      finalText: `Completed settled turn #${t}.`,
      authFailed: false,
    });
  }
  push({ type: "user_message", text: "Stream a live response", queued: false });
  push({ type: "model_request_started" });
  return events;
}

const activeLogs: [string, string][] = [];

async function mountStreamingTab(opts: {
  label: string;
  settledTurns: number;
  remote: boolean;
  withRemoteAttachments: boolean;
}) {
  resetSpies();
  const id = `tabview-memo-${opts.label}-${Math.random().toString(36).slice(2, 7)}`;
  const tabId = `${id}-tab`;
  activeLogs.push([id, tabId]);
  const session: SessionEntry = {
    id,
    projectPath: "/workspace",
    cwd: "/workspace",
    title: `Memo ${opts.label}`,
    created: "",
    modified: "",
    archived: false,
    pinned: false,
    worktreeRemoved: false,
    tabs: [
      {
        id: tabId,
        harness: "claude",
        model: "claude-opus-4-6",
        permissionMode: "default",
        status: "in_progress",
        created: "",
        modified: "",
      },
    ],
  };

  const history = makeSettledHistory(id, tabId, opts.settledTurns, opts.withRemoteAttachments);
  let seq = history.length;

  spy.invoke.mockImplementation(async (command: string) => {
    if (command === "load_tab_events") return history;
    if (command === "load_tab_events_tail") return { events: history, hasMoreOlder: false, oldestSeq: history[0]?.seq ?? null };
    if (command === "list_harnesses") return [{ id: "claude", name: "Claude Code", available: true }];
    if (command === "list_models" || command === "list_workspaces") return [];
    if (command === "list_projects") return { projects: [], lastSelected: null };
    if (command === "list_sessions") return [session];
    if (command === "chats_dir") return "/home/.raccoon/Chats";
    return null;
  });

  upsertSession(session);
  replaceTabEvents(id, tabId, history);

  let backend: SessionBackend | undefined;
  if (opts.remote) {
    const base = localSessionBackend(id);
    backend = {
      ...base,
      key: `cloud:org1:ws1:${id}`,
      logSessionId: id,
      caps: { ...base.caps, local: false, write: true },
      turns: undefined,
    };
  }

  function Host() {
    const current = useSessionStore().sessions.find((s) => s.id === id)!;
    return (
      <TooltipProvider>
        <TabView session={current} tab={current.tabs[0]} active backend={backend} />
      </TooltipProvider>
    );
  }

  render(<Host />);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
    flushRaf();
  });
  act(() => {
    replaceTabEvents(id, tabId, history);
    flushRaf();
  });

  // Prime the leading-edge delta so measured frames exercise steady-state 60fps streaming.
  act(() => {
    applyEvent({
      id: `d-prime-${id}`,
      sessionId: id,
      tabId,
      harness: "claude",
      seq: ++seq,
      ts: new Date().toISOString(),
      payload: {
        type: "delta",
        delta: "text_delta",
        block: { messageId: "msg-live", index: 0 },
        text: "Start ",
      },
    });
    flushRaf();
  });

  const mountedTurnKeys = [...spy.turnBlockRenders.keys()];
  const liveTurnKey = mountedTurnKeys[mountedTurnKeys.length - 1];
  const settledKeys = mountedTurnKeys.filter((k) => k !== liveTurnKey);

  resetSpies();
  return { id, tabId, nextSeq: () => ++seq, settledKeys, liveTurnKey };
}

beforeEach(() => {
  rafCallbacks = [];
  rafId = 0;
  spy.invoke.mockReset();
  vi.stubGlobal("ResizeObserver", QuietResizeObserver);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("reduced-motion"),
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    rafCallbacks.push(cb);
    return ++rafId;
  });
  vi.stubGlobal("cancelAnimationFrame", () => {
    rafCallbacks = [];
  });
});

afterEach(() => {
  cleanup();
  while (activeLogs.length) {
    const [sessionId, tabId] = activeLogs.pop()!;
    dropTabLog(sessionId, tabId);
  }
  vi.unstubAllGlobals();
});

describe("TabView 60fps streaming memoization", () => {
  it("keeps settled TurnBlocks and Composer idle across 60 streaming text deltas on a local tab", async () => {
    const { id, tabId, nextSeq, settledKeys, liveTurnKey } = await mountStreamingTab({
      label: "local",
      settledTurns: 10,
      remote: false,
      withRemoteAttachments: false,
    });
    expect(settledKeys).toHaveLength(10);

    for (let f = 0; f < 60; f++) {
      act(() => {
        applyEvent({
          id: `d-${id}-${f}`,
          sessionId: id,
          tabId,
          harness: "claude",
          seq: nextSeq(),
          ts: new Date().toISOString(),
          payload: {
            type: "delta",
            delta: "text_delta",
            block: { messageId: "msg-live", index: 0 },
            text: `tok_${f} `,
          },
        });
        flushRaf();
      });
    }

    const settledTotal = settledKeys.reduce((sum, key) => sum + (spy.turnBlockRenders.get(key) ?? 0), 0);
    expect(settledTotal).toBe(0);
    expect(spy.turnBlockRenders.get(liveTurnKey)).toBe(60);
    expect(spy.composerRenders).toBe(0);
    expect(spy.editMessageRefs.size).toBe(1);
  });

  it("keeps settled TurnBlocks and Composer idle across 60 streaming text deltas on a remote tab without attachments", async () => {
    const { id, tabId, nextSeq, settledKeys, liveTurnKey } = await mountStreamingTab({
      label: "remote-plain",
      settledTurns: 10,
      remote: true,
      withRemoteAttachments: false,
    });
    expect(settledKeys).toHaveLength(10);

    for (let f = 0; f < 60; f++) {
      act(() => {
        applyEvent({
          id: `d-${id}-${f}`,
          sessionId: id,
          tabId,
          harness: "claude",
          seq: nextSeq(),
          ts: new Date().toISOString(),
          payload: {
            type: "delta",
            delta: "text_delta",
            block: { messageId: "msg-live", index: 0 },
            text: `tok_${f} `,
          },
        });
        flushRaf();
      });
    }

    const settledTotal = settledKeys.reduce((sum, key) => sum + (spy.turnBlockRenders.get(key) ?? 0), 0);
    expect(settledTotal).toBe(0);
    expect(spy.turnBlockRenders.get(liveTurnKey)).toBe(60);
    expect(spy.composerRenders).toBe(0);
    expect(spy.editPromptRefs.size).toBe(1);
  });

  it("reuses cached sanitized turns and keeps settled TurnBlocks and Composer idle on a remote tab with attachments", async () => {
    const { id, tabId, nextSeq, settledKeys, liveTurnKey } = await mountStreamingTab({
      label: "remote-attach",
      settledTurns: 10,
      remote: true,
      withRemoteAttachments: true,
    });
    expect(settledKeys).toHaveLength(10);

    for (let f = 0; f < 60; f++) {
      act(() => {
        applyEvent({
          id: `d-${id}-${f}`,
          sessionId: id,
          tabId,
          harness: "claude",
          seq: nextSeq(),
          ts: new Date().toISOString(),
          payload: {
            type: "delta",
            delta: "text_delta",
            block: { messageId: "msg-live", index: 0 },
            text: `tok_${f} `,
          },
        });
        flushRaf();
      });
    }

    const settledTotal = settledKeys.reduce((sum, key) => sum + (spy.turnBlockRenders.get(key) ?? 0), 0);
    expect(settledTotal).toBe(0);
    expect(spy.turnBlockRenders.get(liveTurnKey)).toBe(60);
    expect(spy.composerRenders).toBe(0);
    expect(spy.editPromptRefs.size).toBe(1);
    expect(spy.sanitizeUniqueObjects.size).toBe(10);
  });

  it("keeps settled TurnBlocks idle and callback refs stable when committed usage updates re-render TabView", async () => {
    const { id, tabId, nextSeq, settledKeys } = await mountStreamingTab({
      label: "usage-updates",
      settledTurns: 10,
      remote: false,
      withRemoteAttachments: false,
    });
    expect(settledKeys).toHaveLength(10);

    for (let i = 0; i < 10; i++) {
      act(() => {
        applyEvent({
          id: `u-${id}-${i}`,
          sessionId: id,
          tabId,
          harness: "claude",
          seq: nextSeq(),
          ts: new Date().toISOString(),
          payload: {
            type: "usage_update",
            inputTokens: 1000 + i * 50,
            outputTokens: 200 + i * 10,
            cacheReadTokens: 500,
            cacheWriteTokens: 0,
            costUsd: 0.01 * (i + 1),
            contextUsed: 1700 + i * 60,
          },
        });
        flushRaf();
      });
    }

    const settledTotal = settledKeys.reduce((sum, key) => sum + (spy.turnBlockRenders.get(key) ?? 0), 0);
    expect(settledTotal).toBe(0);
    expect(spy.editMessageRefs.size).toBe(1);
    expect(spy.composerPropRefs.onStop.size).toBe(1);
    expect(spy.composerPropRefs.onSetModel.size).toBe(1);
  });

  it("skips re-rendering a hidden mounted TabView when unrelated sessions update", async () => {
    const id = `hidden-tab-${Math.random().toString(36).slice(2, 7)}`;
    const tabId = `${id}-tab`;
    activeLogs.push([id, tabId]);
    const session: SessionEntry = {
      id,
      projectPath: "/workspace",
      cwd: "/workspace",
      title: "Hidden Tab",
      created: "",
      modified: "",
      archived: false,
      pinned: false,
      worktreeRemoved: false,
      tabs: [
        {
          id: tabId,
          harness: "claude",
          model: "claude-opus-4-6",
          permissionMode: "default",
          status: "idle",
          created: "",
          modified: "",
        },
      ],
    };

    spy.invoke.mockImplementation(async (command: string) => {
      if (command === "load_tab_events") return [];
      if (command === "load_tab_events_tail") return { events: [], hasMoreOlder: false, oldestSeq: null };
      if (command === "list_harnesses") return [{ id: "claude", name: "Claude Code", available: true }];
      if (command === "list_models" || command === "list_workspaces") return [];
      if (command === "list_projects") return { projects: [], lastSelected: null };
      if (command === "list_sessions") return [session];
      if (command === "chats_dir") return "/home/.raccoon/Chats";
      return null;
    });

    upsertSession(session);
    replaceTabEvents(id, tabId, []);

    let commits = 0;
    render(
      <TooltipProvider>
        <Profiler id="hidden-tab" onRender={() => { commits++; }}>
          <TabView session={session} tab={session.tabs[0]} active={false} />
        </Profiler>
      </TooltipProvider>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
      flushRaf();
    });

    commits = 0;
    for (let i = 0; i < 15; i++) {
      act(() => {
        upsertSession({
          id: `other-session-${i}`,
          projectPath: "/other-repo",
          cwd: "/other-repo",
          title: `Other ${i}`,
          created: "",
          modified: "",
          archived: false,
          pinned: false,
          worktreeRemoved: false,
          tabs: [
            {
              id: `other-tab-${i}`,
              harness: "claude",
              model: "claude-opus-4-6",
              permissionMode: "default",
              status: "in_progress",
              created: "",
              modified: "",
            },
          ],
        });
      });
    }

    expect(commits).toBe(0);
  });

  it("clears an active local error as soon as a streaming delta advances progress past its sequence", async () => {
    const id = `err-clear-${Math.random().toString(36).slice(2, 7)}`;
    const tabId = `${id}-tab`;
    activeLogs.push([id, tabId]);
    const session: SessionEntry = {
      id,
      projectPath: "/workspace",
      cwd: "/workspace",
      title: "Error Clear Tab",
      created: "",
      modified: "",
      archived: false,
      pinned: false,
      worktreeRemoved: false,
      tabs: [
        {
          id: tabId,
          harness: "claude",
          model: "claude-opus-4-6",
          permissionMode: "default",
          status: "in_progress",
          created: "",
          modified: "",
        },
      ],
    };
    const history: AgentEvent[] = [
      {
        id: `e-${id}-1`,
        sessionId: id,
        tabId,
        harness: "claude",
        seq: 1,
        ts: "2026-12-01T10:00:00Z",
        payload: { type: "user_message", text: "Run task", queued: false },
      },
      {
        id: `e-${id}-2`,
        sessionId: id,
        tabId,
        harness: "claude",
        seq: 2,
        ts: "2026-12-01T10:00:01Z",
        payload: { type: "model_request_started" },
      },
    ];
    spy.invoke.mockImplementation(async (command: string) => {
      if (command === "load_tab_events") return history;
      if (command === "load_tab_events_tail") return { events: history, hasMoreOlder: false, oldestSeq: 1 };
      if (command === "list_harnesses") return [{ id: "claude", name: "Claude Code", available: true }];
      if (command === "list_models" || command === "list_workspaces") return [];
      if (command === "list_projects") return { projects: [], lastSelected: null };
      if (command === "list_sessions") return [session];
      if (command === "chats_dir") return "/home/.raccoon/Chats";
      if (command === "interrupt_turn") throw new Error("backend busy");
      return null;
    });

    upsertSession(session);
    replaceTabEvents(id, tabId, history);

    render(
      <TooltipProvider>
        <TabView session={session} tab={session.tabs[0]} active />
      </TooltipProvider>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
      flushRaf();
    });

    // Trigger an interrupt failure to set a localError anchored at seq 2.
    const stopButton = screen.getByRole("button", { name: /stop|interrupt/i });
    fireEvent.click(stopButton);
    await waitFor(() => {
      expect(screen.getByText(/Couldn’t interrupt the turn\. Try again\./)).toBeTruthy();
    });

    // A streaming delta at seq 3 advances lastProgressSeq past seq 2 and must clear the notice.
    act(() => {
      applyEvent({
        id: `d-${id}-3`,
        sessionId: id,
        tabId,
        harness: "claude",
        seq: 3,
        ts: "2026-12-01T10:00:02Z",
        payload: {
          type: "delta",
          delta: "text_delta",
          block: { messageId: "msg-live", index: 0 },
          text: "Continuing...",
        },
      });
      flushRaf();
    });

    await waitFor(() => {
      expect(screen.queryByText(/Couldn’t interrupt the turn\. Try again\./)).toBeNull();
    });
  });

  it("preserves carried-over continuation history when editing the first prompt after reset clears the tab log", async () => {
    resetSpies();
    const { continuationPrompt, withUserMessage } = await import("@/lib/continuation");
    const id = `tabview-edit-cont-${Math.random().toString(36).slice(2, 7)}`;
    const tabId = `${id}-tab`;
    activeLogs.push([id, tabId]);
    const session: SessionEntry = {
      id,
      projectPath: "/workspace",
      cwd: "/workspace",
      title: "Edit continuation",
      created: "",
      modified: "",
      archived: false,
      pinned: false,
      worktreeRemoved: false,
      tabs: [
        {
          id: tabId,
          harness: "claude",
          model: "claude-opus-4-6",
          permissionMode: "default",
          status: "idle",
          created: "",
          modified: "",
        },
      ],
    };

    const carriedPrompt = withUserMessage(
      continuationPrompt(
        {
          sessionId: id,
          tabId: "prev-tab",
          title: "Previous agent chat",
          provider: "codex",
          providerSessionId: "prev-provider-session",
          cwd: "/workspace",
          sourceActive: false,
          transcriptPath: null,
          fullUnavailableReason: null,
          lastPrompt: "Carried summary from previous agent",
          lastUpdate: "Done",
          partialCapture: "Carried summary from previous agent",
        },
        "focused",
      ),
      "Original question",
    );
    const initialHistory: AgentEvent[] = [
      {
        id: `ev-${id}-1`,
        sessionId: id,
        tabId,
        harness: "claude",
        seq: 1,
        ts: "2026-12-01T10:00:00Z",
        payload: { type: "user_message", text: carriedPrompt, queued: false },
      },
      {
        id: `ev-${id}-2`,
        sessionId: id,
        tabId,
        harness: "claude",
        seq: 2,
        ts: "2026-12-01T10:00:01Z",
        payload: { type: "assistant_text", text: "Old answer" },
      },
      {
        id: `ev-${id}-3`,
        sessionId: id,
        tabId,
        harness: "claude",
        seq: 3,
        ts: "2026-12-01T10:00:02Z",
        payload: { type: "turn_completed", status: "ok", finalText: "Old answer", authFailed: false },
      },
    ];

    spy.invoke.mockImplementation(async (command: string) => {
      if (command === "load_tab_events") return initialHistory;
      if (command === "load_tab_events_tail") return { events: initialHistory, hasMoreOlder: false, oldestSeq: 1 };
      if (command === "list_harnesses") return [{ id: "claude", name: "Claude Code", available: true }];
      if (command === "list_models" || command === "list_workspaces") return [];
      if (command === "list_projects") return { projects: [], lastSelected: null };
      if (command === "list_sessions") return [session];
      if (command === "chats_dir") return "/home/.raccoon/Chats";
      return null;
    });

    const sentPrompts: string[] = [];
    const base = localSessionBackend(id);
    const backend: SessionBackend = {
      ...base,
      send: vi.fn(async (_tid: string, text: string) => {
        sentPrompts.push(text);
        return { events: [], queued: false };
      }),
      turns: {
        ...base.turns!,
        previewReset: vi.fn(async () => ({
          canRevertFiles: true,
          unavailableReason: null,
          files: [],
          overlap: [],
          overlapToken: null,
          isRunning: false,
          rewindStrategy: "nativeJsonl" as const,
        })),
        reset: vi.fn(async () => {
          // Simulate local reloadTabHistory clearing the tab log before seq 1 and re-rendering TabView.
          act(() => {
            replaceTabEvents(id, tabId, []);
            flushRaf();
          });
          await new Promise((r) => setTimeout(r, 10));
          return null;
        }),
      },
    };

    upsertSession(session);
    replaceTabEvents(id, tabId, initialHistory);

    function Host() {
      const current = useSessionStore().sessions.find((s) => s.id === id)!;
      return (
        <TooltipProvider>
          <TabView session={current} tab={current.tabs[0]} active backend={backend} />
        </TooltipProvider>
      );
    }

    render(<Host />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
      flushRaf();
    });

    // Click Edit on the user prompt, update its text, and save via the inline edit submit button.
    fireEvent.click(screen.getByRole("button", { name: /edit/i }));
    const editor = await screen.findByDisplayValue("Original question");
    fireEvent.change(editor, { target: { value: "Edited question" } });
    fireEvent.click(screen.getAllByRole("button", { name: /save|send/i })[0]);

    await waitFor(() => {
      expect(sentPrompts).toHaveLength(1);
    });
    expect(sentPrompts[0]).toContain("Carried summary from previous agent");
    expect(sentPrompts[0]).toContain("Edited question");
    expect(sentPrompts[0]).not.toContain("Original question");
  });
});
