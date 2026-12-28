import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionEntry, TabEntry } from "@/types/session";

// PRO-261: after a reset the chat says which turn it went back to and how many files were restored, with Undo reset.
const mocks = vi.hoisted(() => ({ invoke: vi.fn(), views: { views: {}, errors: {}, info: {}, switching: {}, waiting: {} } }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/lib/notify", () => ({ noteStatusChange: vi.fn() }));
vi.mock("@/lib/changes", () => ({ changeRange: () => ({}), useChanges: () => ({ files: [] }) }));
vi.mock("@/lib/tabViews", () => ({
  useTabViews: () => mocks.views, isPtyFirst: () => false, startTabAgent: vi.fn(), terminalPaneId: (id: string) => id,
  clearTabViewError: vi.fn(), forgetTabView: vi.fn(), leaveTerminalView: vi.fn(),
}));
vi.mock("@/components/terminal/TerminalView", () => ({ TerminalView: () => null }));
vi.mock("@/components/chat/Dictation", () => ({ DictationStatus: () => null, MicButton: () => null, useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, toggle: vi.fn(), prepareSend: vi.fn(() => vi.fn()) }), useDictationShortcuts: vi.fn() }));
vi.mock("./ContinuationDialog", () => ({ ContinuationDialog: () => null }));
// The empty chat's canvas animation needs a 2D context jsdom does not have.
vi.mock("@/components/raccoon/Raccoon", () => ({ RaccoonScene: () => null, RaccoonRunner: () => null }));

import { TabView, resetNotice } from "./TabView";
import { TooltipProvider } from "@/components/ui/tooltip";
import { dropTabLog } from "@/lib/agentEvents";
import { upsertSession } from "@/lib/sessions";

let session: SessionEntry;
class QuietResizeObserver { observe() {} unobserve() {} disconnect() {} }
function open(extra: Record<string, unknown>) {
  const id = `reset-${Math.random().toString(36).slice(2)}`;
  session = { id, projectPath: "/workspace", cwd: "/workspace", title: "Reset", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false,
    tabs: [{ id: `${id}-tab`, harness: "claude", model: "default", permissionMode: "default", status: "idle", created: "", modified: "", resetBackupId: "backup", ...extra } as TabEntry] };
  upsertSession(session);
  render(<TooltipProvider><TabView session={session} tab={session.tabs[0]} active /></TooltipProvider>);
}
beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation((command: string) => Promise.resolve(command.startsWith("list_") || command === "load_tab_events" ? [] : null));
  vi.stubGlobal("ResizeObserver", QuietResizeObserver);
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { cleanup(); dropTabLog(session.id, session.tabs[0].id); vi.unstubAllGlobals(); });

it("shows the turn and the restored files, and Undo reset restores them too", async () => {
  open({ resetTurn: 2, resetFilesRestored: 3 });
  const notice = await screen.findByText("Reset to turn 2 · 3 files restored");
  fireEvent.click(within(notice.parentElement!).getByRole("button", { name: "Undo reset" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("The 3 files it restored go back to how they were before the reset.");
  fireEvent.click(within(dialog).getByRole("button", { name: "Undo reset" }));
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("reset_chat", { sessionId: session.id, tabId: session.tabs[0].id, endSeq: null, resetFiles: false, confirm: null }));
});

it("names the turn of a chat-only reset without a file count", async () => {
  open({ resetTurn: 1 });
  expect(await screen.findByText("Reset to turn 1")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Undo reset" }));
  expect((await screen.findByRole("dialog")).textContent).not.toContain("files it restored");
});

it("shows the transcript notice for a tab forked from an earlier turn (PRO-236)", async () => {
  open({ forkedFromTitle: "Fix duplicate permission cards", forkedFromTurn: 2 } as Record<string, unknown>);
  const notice = await screen.findByTestId("fork-notice");
  expect(within(notice).getByTestId("forked-from").textContent).toBe("Forked from Fix duplicate permission cards · turn 2");
});

it.each([undefined, "structuredStdio", "experimentalCodexStdio"])("forks from a turn whatever the chat runs over (%s)", async (transport) => {
  mocks.invoke.mockImplementation((command: string, args?: { sessionId: string; tabId: string }) => {
    const event = (seq: number, payload: object) => ({ id: `e${seq}`, sessionId: args?.sessionId, tabId: args?.tabId, harness: "claude", seq, ts: "2026-12-28T10:00:00Z", payload });
    if (command === "load_tab_events") return Promise.resolve([
      event(1, { type: "user_message", text: "List the files", images: [], queued: false }),
      event(2, { type: "assistant_text", text: "Two files." }),
      event(3, { type: "turn_completed", status: "ok" }),
    ]);
    return Promise.resolve(command.startsWith("list_") ? [] : null);
  });
  open({ transport, resetBackupId: undefined });
  const trigger = await screen.findByRole("button", { name: "Turn actions" });
  fireEvent.keyDown(trigger, { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: /^Fork to new tab/ }));
  await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("fork_turn", { sessionId: session.id, tabId: session.tabs[0].id, endSeq: 3, into: "tab" }));
});

it("words the notice for one file and for a reset saved by an older version", () => {
  const tab = { id: "t", harness: "claude", status: "idle", created: "", modified: "" } as TabEntry;
  expect(resetNotice({ ...tab, resetTurn: 4, resetFilesRestored: 1 } as TabEntry)).toBe("Reset to turn 4 · 1 file restored");
  expect(resetNotice({ ...tab, resetTurn: 4, resetFilesRestored: 0 } as TabEntry)).toBe("Reset to turn 4 · 0 files restored");
  expect(resetNotice({ ...tab, resetTurn: 0 } as TabEntry)).toBe("Chat reset");
  expect(resetNotice(tab)).toBe("Chat reset");
});

it("a remote session's Undo reset goes to its runtime, not this computer (#1326)", async () => {
  const { localSessionBackend } = await import("@/lib/sessionBackend");
  const reset = vi.fn(async () => null);
  const id = `reset-${Math.random().toString(36).slice(2)}`;
  session = { id, projectPath: "/workspace", cwd: "/workspace", title: "Reset", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false,
    tabs: [{ id: `${id}-tab`, harness: "claude", model: "default", permissionMode: "default", status: "idle", created: "", modified: "", resetLogId: "generation-2", resetBackupId: "generation-2", resetTurn: 2 } as TabEntry] };
  const local = localSessionBackend(id);
  const backend = { ...local, kind: "cloud" as const, key: `cloud:o:w:${id}`, caps: { ...local.caps, local: false, recovery: false },
    turns: { checkpoints: local.turns!.checkpoints, reset, fork: vi.fn() } };
  render(<TooltipProvider><TabView session={session} tab={session.tabs[0]} active backend={backend} /></TooltipProvider>);
  fireEvent.click(within((await screen.findByText("Reset to turn 2")).parentElement!).getByRole("button", { name: "Undo reset" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Undo reset" }));
  await waitFor(() => expect(reset).toHaveBeenCalledWith(session.tabs[0].id, null, false, null, undefined));
  expect(mocks.invoke).not.toHaveBeenCalledWith("reset_chat", expect.anything());
});

it("unlocks undo/reset for ACP, Pi, and structured_stdio tabs and dispatches workspace-files-changed on reset", async () => {
  const filesChanged = vi.fn();
  window.addEventListener("workspace-files-changed", filesChanged);
  try {
    open({ harness: "pi", transport: "structured_stdio", resetTurn: 2, resetFilesRestored: 1 });
    const notice = await screen.findByText("Reset to turn 2 · 1 file restored");
    fireEvent.click(within(notice.parentElement!).getByRole("button", { name: "Undo reset" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Undo reset" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("reset_chat", {
      sessionId: session.id,
      tabId: session.tabs[0].id,
      endSeq: null,
      resetFiles: false,
      confirm: null,
    }));
    expect(filesChanged).toHaveBeenCalled();
  } finally {
    window.removeEventListener("workspace-files-changed", filesChanged);
  }
});

it("inline edit with 0 changed files rewinds beforeTurn directly and sends edited text without modal", async () => {
  const id = `edit-${Math.random().toString(36).slice(2)}`;
  const tabId = `${id}-tab`;
  session = {
    id,
    projectPath: "/workspace",
    cwd: "/workspace",
    title: "Edit test",
    created: "",
    modified: "",
    archived: false,
    pinned: false,
    worktreeRemoved: false,
    tabs: [{ id: tabId, harness: "claude", model: "default", permissionMode: "default", status: "idle", created: "", modified: "" } as TabEntry],
  };
  upsertSession(session);
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "load_tab_events") {
      return [
        { id: "e1", sessionId: id, tabId, harness: "claude", seq: 1, ts: "2026-12-11T10:00:00Z", payload: { type: "user_message", text: "Old prompt", queued: false } },
        { id: "e2", sessionId: id, tabId, harness: "claude", seq: 2, ts: "2026-12-11T10:00:01Z", payload: { type: "turn_started" } },
        { id: "e3", sessionId: id, tabId, harness: "claude", seq: 3, ts: "2026-12-11T10:00:02Z", payload: { type: "assistant_text", text: "Old reply" } },
        { id: "e4", sessionId: id, tabId, harness: "claude", seq: 4, ts: "2026-12-11T10:00:03Z", payload: { type: "turn_completed", status: "ok", finalText: "Old reply" } },
      ];
    }
    if (command === "preview_reset_chat") {
      return { canRevertFiles: true, unavailableReason: null, files: [], overlap: [], overlapToken: null, isRunning: false, rewindStrategy: "nativeJsonl" };
    }
    if (command === "send_message") {
      return { queued: false, events: [] };
    }
    return command.startsWith("list_") ? [] : null;
  });

  render(<TooltipProvider><TabView session={session} tab={session.tabs[0]} active /></TooltipProvider>);
  const editBtn = await screen.findByTestId("prompt-edit-resend");
  fireEvent.click(editBtn);
  const textarea = screen.getByTestId("inline-edit-textarea") as HTMLTextAreaElement;
  fireEvent.change(textarea, { target: { value: "Updated prompt" } });
  fireEvent.click(screen.getByTestId("inline-edit-save"));

  await waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith("reset_chat", {
      sessionId: id,
      tabId,
      endSeq: 1,
      resetFiles: false,
      confirm: null,
      boundary: "beforeTurn",
    }),
  );
  await waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith("send_message", expect.objectContaining({
      sessionId: id,
      tabId,
      text: "Updated prompt",
    })),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("inline edit with file changes opens Confirm Edit & Rewind modal, then rewinds and sends on confirm", async () => {
  const id = `edit-files-${Math.random().toString(36).slice(2)}`;
  const tabId = `${id}-tab`;
  session = {
    id,
    projectPath: "/workspace",
    cwd: "/workspace",
    title: "Edit files test",
    created: "",
    modified: "",
    archived: false,
    pinned: false,
    worktreeRemoved: false,
    tabs: [{ id: tabId, harness: "claude", model: "default", permissionMode: "default", status: "idle", created: "", modified: "" } as TabEntry],
  };
  upsertSession(session);
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "load_tab_events") {
      return [
        { id: "e1", sessionId: id, tabId, harness: "claude", seq: 1, ts: "2026-12-11T10:00:00Z", payload: { type: "user_message", text: "Change plan", queued: false } },
        { id: "e2", sessionId: id, tabId, harness: "claude", seq: 2, ts: "2026-12-11T10:00:01Z", payload: { type: "turn_started" } },
        { id: "e3", sessionId: id, tabId, harness: "claude", seq: 3, ts: "2026-12-11T10:00:02Z", payload: { type: "turn_completed", status: "ok", finalText: "Changed." } },
      ];
    }
    if (command === "preview_reset_chat") {
      return {
        canRevertFiles: true,
        unavailableReason: null,
        files: [{ path: "plan.json", status: "modified", additions: 5, deletions: 2 }],
        overlap: [],
        overlapToken: null,
        isRunning: false,
        rewindStrategy: "nativeJsonl",
      };
    }
    if (command === "send_message") {
      return { queued: false, events: [] };
    }
    return command.startsWith("list_") ? [] : null;
  });

  render(<TooltipProvider><TabView session={session} tab={session.tabs[0]} active /></TooltipProvider>);
  fireEvent.click(await screen.findByTestId("prompt-edit-resend"));
  fireEvent.change(screen.getByTestId("inline-edit-textarea"), { target: { value: "Revised plan" } });
  fireEvent.click(screen.getByTestId("inline-edit-save"));

  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("Rewind to edit?");
  expect(dialog.textContent).toContain("plan.json");
  fireEvent.click(within(dialog).getByTestId("reset-confirm-button"));

  await waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith("reset_chat", {
      sessionId: id,
      tabId,
      endSeq: 1,
      resetFiles: true,
      confirm: null,
      boundary: "beforeTurn",
    }),
  );
  await waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith("send_message", expect.objectContaining({
      sessionId: id,
      tabId,
      text: "Revised plan",
    })),
  );
});

it("Confirm Undo (beforeTurn) restores Turn N's prompt text into an empty composer draft", async () => {
  const id = `undo-restore-${Math.random().toString(36).slice(2)}`;
  const tabId = `${id}-tab`;
  session = {
    id,
    projectPath: "/workspace",
    cwd: "/workspace",
    title: "Undo restore test",
    created: "",
    modified: "",
    archived: false,
    pinned: false,
    worktreeRemoved: false,
    tabs: [{ id: tabId, harness: "claude", model: "default", permissionMode: "default", status: "idle", created: "", modified: "" } as TabEntry],
  };
  upsertSession(session);
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "load_tab_events") {
      return [
        { id: "e1", sessionId: id, tabId, harness: "claude", seq: 1, ts: "2026-12-11T10:00:00Z", payload: { type: "user_message", text: "Restore me into composer", queued: false } },
        { id: "e2", sessionId: id, tabId, harness: "claude", seq: 2, ts: "2026-12-11T10:00:01Z", payload: { type: "turn_started" } },
        { id: "e3", sessionId: id, tabId, harness: "claude", seq: 3, ts: "2026-12-11T10:00:02Z", payload: { type: "turn_completed", status: "ok", finalText: "Done." } },
      ];
    }
    if (command === "preview_reset_chat") {
      return { canRevertFiles: true, unavailableReason: null, files: [], overlap: [], overlapToken: null, isRunning: false, rewindStrategy: "nativeJsonl" };
    }
    return command.startsWith("list_") ? [] : null;
  });

  render(<TooltipProvider><TabView session={session} tab={session.tabs[0]} active /></TooltipProvider>);
  fireEvent.click(await screen.findByTestId("prompt-undo"));
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(dialog.textContent).toContain("The chat goes back to this message. No file changes."));
  fireEvent.click(within(dialog).getByTestId("reset-confirm-button"));

  await waitFor(() =>
    expect(mocks.invoke).toHaveBeenCalledWith("reset_chat", {
      sessionId: id,
      tabId,
      endSeq: 1,
      resetFiles: true,
      confirm: null,
      boundary: "beforeTurn",
    }),
  );
  await waitFor(() =>
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Restore me into composer"),
  );
});

it("a remote session that cannot reset shows no Undo (#1326)", async () => {
  const { localSessionBackend } = await import("@/lib/sessionBackend");
  const id = `reset-${Math.random().toString(36).slice(2)}`;
  session = { id, projectPath: "/workspace", cwd: "/workspace", title: "Reset", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false,
    tabs: [{ id: `${id}-tab`, harness: "claude", model: "default", permissionMode: "default", status: "idle", created: "", modified: "", resetBackupId: "generation-2", resetTurn: 2 } as TabEntry] };
  const local = localSessionBackend(id);
  const backend = { ...local, kind: "cloud" as const, key: `cloud:o:w:${id}`, caps: { ...local.caps, local: false, recovery: false }, turns: undefined };
  render(<TooltipProvider><TabView session={session} tab={session.tabs[0]} active backend={backend} /></TooltipProvider>);
  await screen.findByRole("textbox");
  expect(screen.queryByText("Reset to turn 2")).toBeNull();
});

it("never rewinds silently when the file preview fails or files can't be reverted: it asks first (G10)", async () => {
  for (const failure of ["preview", "unrevertable"] as const) {
    const id = `edit-g10-${failure}-${Math.random().toString(36).slice(2)}`;
    const tabId = `${id}-tab`;
    session = {
      id, projectPath: "/workspace", cwd: "/workspace", title: "Edit G10", created: "", modified: "", archived: false, pinned: false, worktreeRemoved: false,
      tabs: [{ id: tabId, harness: "claude", model: "default", permissionMode: "default", status: "idle", created: "", modified: "" } as TabEntry],
    };
    upsertSession(session);
    mocks.invoke.mockReset();
    mocks.invoke.mockImplementation(async (command: string) => {
      if (command === "load_tab_events") {
        return [
          { id: "e1", sessionId: id, tabId, harness: "claude", seq: 1, ts: "2026-12-11T10:00:00Z", payload: { type: "user_message", text: "Change plan", queued: false } },
          { id: "e2", sessionId: id, tabId, harness: "claude", seq: 2, ts: "2026-12-11T10:00:01Z", payload: { type: "turn_started" } },
          { id: "e3", sessionId: id, tabId, harness: "claude", seq: 3, ts: "2026-12-11T10:00:02Z", payload: { type: "turn_completed", status: "ok", finalText: "Changed." } },
        ];
      }
      if (command === "preview_reset_chat") {
        if (failure === "preview") throw new Error("checkpoint store unreadable");
        return {
          canRevertFiles: false, unavailableReason: "This agent's file history can't be restored.",
          files: [{ path: "plan.json", status: "modified", additions: 5, deletions: 2 }],
          overlap: [], overlapToken: null, isRunning: false, rewindStrategy: "nativeJsonl",
        };
      }
      if (command === "send_message") return { queued: false, events: [] };
      return command.startsWith("list_") ? [] : null;
    });

    const view = render(<TooltipProvider><TabView session={session} tab={session.tabs[0]} active /></TooltipProvider>);
    fireEvent.click(await screen.findByTestId("prompt-edit-resend"));
    fireEvent.change(screen.getByTestId("inline-edit-textarea"), { target: { value: "Revised plan" } });
    fireEvent.click(screen.getByTestId("inline-edit-save"));

    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Rewind to edit?");
    if (failure === "preview") {
      await waitFor(() => expect(within(dialog).getByTestId("reset-preview-failed").textContent).toMatch(/couldn.t check/i));
    } else {
      expect(within(dialog).getByTestId("reset-revert-unavailable").textContent).toContain("can't be restored");
    }
    expect(mocks.invoke).not.toHaveBeenCalledWith("reset_chat", expect.anything());
    view.unmount();
  }
});
