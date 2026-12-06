import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessInfo, Project, SessionEntry } from "@/types/session";

const { invoke, openUrl } = vi.hoisted(() => ({ invoke: vi.fn(), openUrl: vi.fn() }));
let deliverDictation: (payload: unknown) => void = () => {};

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: (e: { payload: unknown }) => void) => {
    if (name === "dictation") deliverDictation = (payload) => cb({ payload });
    return () => {};
  }),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }),
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl }));
vi.mock("@/components/ui/tooltip", () => ({
  WithTooltip: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/lib/hotkeys", () => ({
  keycaps: () => [],
  useHotkey: vi.fn(),
  useShortcut: vi.fn(),
  useHeldShortcut: vi.fn(),
  useShortcutKeys: () => [],
  useShortcutKeycaps: () => () => [],
}));

const project: Project = { name: "app", path: "/repos/app", kind: "git" };
const harness = {
  id: "claude",
  name: "Claude Code",
  available: true,
  installHint: "",
  installUrl: "",
} as HarnessInfo;

const store = vi.hoisted(() => ({
  projects: [] as Project[],
  harnesses: [] as HarnessInfo[],
  workspaces: {} as Record<string, []>,
  selectedProject: null as string | null,
  newSessionPreset: null as { projectPath: string; cwd: string | null; fromBranch?: string } | null,
  newSessionChat: false,
  newSessionSectionId: null as string | null,
  startFromRequest: 0,
  chatsPath: null as string | null,
}));

vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => store,
  getSessionStore: () => ({ ...store, sessions: [] }),
  clearNewSessionPreset: vi.fn(),
  createChat: vi.fn(),
  createQuickChat: vi.fn(),
  linkSessionIssue: vi.fn(),
  refreshHarnesses: vi.fn(async () => undefined),
  runNewSessionHere: vi.fn(),
  selectProject: vi.fn(),
  selectProjectInSidebar: vi.fn(),
  selectSession: vi.fn(),
  startCloudSessionIn: vi.fn(),
  startSessionIn: vi.fn(),
  upsertSession: vi.fn(),
}));

import { NewSessionView } from "./NewSessionView";
import { BypassDialog } from "./BypassDialog";
import { clearDictationError } from "@/lib/dictation";
import { closeBypass } from "@/lib/dialogs";
import { getPrefs, setPrefs } from "@/lib/prefs";

const emitDictation = async (payload: unknown) => {
  await act(async () => {
    deliverDictation(payload);
  });
};

describe("NewSessionView voice dictation and Bypass mode controls", () => {
  beforeEach(() => {
    store.projects = [project];
    store.harnesses = [harness];
    store.workspaces = {};
    store.selectedProject = project.path;
    store.newSessionPreset = null;
    store.newSessionChat = false;
    store.newSessionSectionId = null;
    store.startFromRequest = 0;

    setPrefs({
      lastAgent: "claude",
      lastModel: {},
      lastEffort: {},
      lastMode: "manual",
      bypassConfirmed: false,
      useWorktree: true,
      lastProject: project.path,
    });
    closeBypass();
    clearDictationError();

    invoke.mockReset();
    invoke.mockImplementation(async (command: string, args?: Record<string, unknown>) => {
      if (command === "dictation_available") return true;
      if (command === "transcription_preferences") return { model: "apple", inputDevice: null, muteWhileRecording: false };
      if (command === "transcription_models") return [];
      if (command === "transcription_personalization_load") {
        return {
          options: {
            context: false,
            project: false,
            session: false,
            terminal: false,
            composer: false,
            remoteContext: false,
            dictionary: false,
            replacements: false,
            snippets: false,
            learn: false,
            guards: false,
            noiseGuard: false,
            retakes: false,
            normalize: false,
            code: false,
            fillers: false,
            language: null,
            sensitiveTargets: [],
          },
          entries: [],
        };
      }
      if (command === "check_agent_readiness") return { state: "ready", detail: null, checkedAt: Date.now() };
      if (command === "agent_accounts_list") return { agent: "claude", accounts: [] };
      if (command === "list_models") return [];
      if (command === "work_status") return { branch: "main", defaultBranch: "main", dirty: false, ahead: 0, behind: 0 };
      if (command === "preview_workspace_name") return "swift-fox";
      if (command === "create_session") {
        const req = (args?.req ?? args) as { tab: { harness: string; model: string; effort: string | null; permissionMode: string } };
        const session: SessionEntry = {
          id: "sess-1",
          kind: "project",
          projectPath: project.path,
          cwd: project.path,
          worktreeName: null,
          branch: "main",
          baseRef: null,
          worktreeRemoved: false,
          title: "Voice task",
          created: "2026-12-05T00:00:00Z",
          modified: "2026-12-05T00:00:00Z",
          archived: false,
          pinned: false,
          activeTab: "tab-1",
          tabs: [
            {
              id: "tab-1",
              harness: req.tab.harness,
              model: req.tab.model,
              effort: req.tab.effort,
              permissionMode: req.tab.permissionMode,
              status: "idle",
              created: "2026-12-05T00:00:00Z",
              modified: "2026-12-05T00:00:00Z",
            },
          ],
        };
        return session;
      }
      return undefined;
    });
  });

  afterEach(async () => {
    await emitDictation({ kind: "stopped" });
    closeBypass();
    clearDictationError();
    cleanup();
  });

  it("renders Mic button beside Submit and streams live voice transcription into the New Session prompt", async () => {
    render(<NewSessionView />);
    const toolbar = screen.getByTestId("new-session-toolbar");
    const mic = within(toolbar).getByTestId("composer-mic-button");
    const submit = within(toolbar).getByTestId("new-session-create");
    expect(mic.getAttribute("aria-label")).toBe("Dictate");
    expect(submit).toBeTruthy();

    const textarea = screen.getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "Plan:" } });
    textarea.focus();
    textarea.setSelectionRange(5, 5);
    fireEvent.mouseUp(textarea);

    await act(async () => fireEvent.click(mic));
    expect(invoke).toHaveBeenCalledWith("dictation_start", expect.objectContaining({ personalization: expect.objectContaining({ target: "new-session" }) }));

    await emitDictation({ kind: "listening" });
    expect(mic.getAttribute("aria-pressed")).toBe("true");
    expect(mic.getAttribute("aria-label")).toBe("Stop dictating");
    expect(screen.getByTestId("dictation-status").textContent).toContain("Listening. Speak, then press the mic again.");

    await emitDictation({ kind: "partial", text: "add unit tests", raw: "add unit tests", segment: 0 });
    expect(textarea.value).toBe("Plan: add unit tests");

    await act(async () => fireEvent.click(mic));
    expect(invoke).toHaveBeenCalledWith("dictation_stop");
    await emitDictation({ kind: "final", text: "add unit tests for bypass", raw: "add unit tests for bypass", segment: 0 });
    await emitDictation({ kind: "stopped" });

    expect(textarea.value).toBe("Plan: add unit tests for bypass");
    expect(mic.getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryByTestId("dictation-status")).toBeNull();
  });

  it("confirms Bypass once via the permission dropdown, launches in bypassPermissions, and switches cleanly afterwards", async () => {
    const { mouseClick } = await import("@/test/press");
    const onCreated = vi.fn();
    render(
      <>
        <NewSessionView onCreated={onCreated} />
        <BypassDialog />
      </>,
    );

    const modeBtn = screen.getByTestId("new-session-permission-mode");
    expect(modeBtn.getAttribute("data-bypass-active")).toBe("false");

    // Selecting Bypass opens the confirmation dialog when bypassConfirmed is false.
    mouseClick(modeBtn);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Bypass/ }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Let Claude Code run without asking?");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Don.t ask again/i }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Bypass permissions" }));

    await waitFor(() => expect(modeBtn.getAttribute("data-bypass-active")).toBe("true"));
    expect(getPrefs().lastMode).toBe("bypassPermissions");
    expect(getPrefs().bypassConfirmed).toBe(true);

    // Switch back to Ask every time from the same dropdown.
    mouseClick(modeBtn);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Ask every time/ }));
    await waitFor(() => expect(modeBtn.getAttribute("data-bypass-active")).toBe("false"));
    expect(getPrefs().lastMode).toBe("manual");

    // Select Bypass again -> immediate activation with no confirmation dialog.
    mouseClick(modeBtn);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Bypass/ }));
    await waitFor(() => expect(modeBtn.getAttribute("data-bypass-active")).toBe("true"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(getPrefs().lastMode).toBe("bypassPermissions");

    // Creating the session passes permissionMode: "bypassPermissions".
    const textarea = screen.getByRole("textbox", { name: "Prompt" });
    fireEvent.change(textarea, { target: { value: "Ship bypass controls" } });
    const createBtn = screen.getByTestId("new-session-create");
    await waitFor(() => expect(createBtn.hasAttribute("disabled")).toBe(false));
    fireEvent.click(createBtn);

    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
    const createCall = invoke.mock.calls.find(([command]) => command === "create_session");
    expect(createCall?.[1]).toMatchObject({
      req: {
        tab: {
          harness: "claude",
          permissionMode: "bypassPermissions",
        },
      },
    });
  });
});
