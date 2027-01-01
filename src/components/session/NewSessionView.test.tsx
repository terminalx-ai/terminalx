import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { cloneElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectNoAutocorrect } from "@/test/autocorrect";
import type { HarnessInfo, Project, SessionEntry } from "@/types/session";
import { dismissErrorKey, getErrorToasts } from "@/lib/errorToasts";

const { dragDropListener, invoke, openDialog } = vi.hoisted(() => ({ dragDropListener: vi.fn(), invoke: vi.fn(), openDialog: vi.fn() }));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: dragDropListener }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children, label }: { children: React.ReactElement<Record<string, unknown>>; label?: string }) => cloneElement(children, label ? { "data-tooltip": label } : {}) }));
vi.mock("@/components/raccoon/Raccoon", () => ({ RaccoonScene: () => null }));
const dictating = vi.hoisted(() => vi.fn(() => false));
vi.mock("@/components/chat/Dictation", () => ({
  DictationStatus: () => null,
  MicButton: () => null,
  NEW_SESSION_TARGET: "new-session",
  useDictationInto: () => ({ dictating: dictating(), state: { phase: "idle" }, toggle: vi.fn() }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("@/lib/dictation", () => ({ stopDictation: vi.fn() }));
const shortcuts = vi.hoisted(() => new Map<string, { handler: () => void | boolean; enabled: boolean }>());
vi.mock("@/lib/hotkeys", () => ({ keycaps: () => [], useHotkey: vi.fn(), useShortcut: (id: string, handler: () => void | boolean, options?: { enabled?: boolean }) => void shortcuts.set(id, { handler, enabled: options?.enabled !== false }), useShortcutKeys: () => [], useShortcutKeycaps: () => () => [] }));
vi.mock("@/lib/models", async (original) => ({
  // The pure helpers stay real; only the list and its loading are stubbed.
  ...(await original<typeof import("@/lib/models")>()),
  EFFORT_LABEL: {},
  PERMISSION_MODES: [{ id: "bypassPermissions", label: "Bypass", hint: "" }],
  refreshModels: vi.fn(),
  upgradeHint: () => null,
  useModels: () => [],
}));
vi.mock("@/lib/dialogs", () => ({ chooseMode: vi.fn() }));
// Settings → Autocorrect is read through the store's subscription, so this one is live.
const autocorrect = vi.hoisted(() => ({ on: false, listeners: new Set<() => void>() }));
// The last agent chosen is saved like the app saves it: a pick is the agent once it is the saved one.
const savedAgent = vi.hoisted(() => ({ lastAgent: "claude", lastMode: "bypassPermissions", favourites: [] as { provider: string; model: string; effort: string | null; fast: boolean }[] }));
vi.mock("@/lib/prefs", () => ({
  usePrefs: () => ({ useWorktree: true, aiEditor: true, lastAgent: savedAgent.lastAgent, lastModel: {}, lastEffort: {}, lastMode: savedAgent.lastMode, lastProject: null }),
  getPrefs: () => ({ autocorrect: autocorrect.on, favourites: savedAgent.favourites, lastModel: {}, lastEffort: {} }),
  setPrefs: vi.fn((patch: { lastAgent?: string }) => { if (patch.lastAgent) savedAgent.lastAgent = patch.lastAgent; }),
  subscribePrefs: (listener: () => void) => {
    autocorrect.listeners.add(listener);
    return () => autocorrect.listeners.delete(listener);
  },
}));

const project = { path: "/repos/raccoon", name: "raccoon" } as Project;
const harness = { id: "claude", name: "Claude", available: true, installHint: "" } as HarnessInfo;
const store = {
  projects: [project] as Project[], selectedProject: project.path as string | null,
  harnesses: [harness], newSessionChat: false,
  newSessionSectionId: null as string | null,
  newSessionPreset: null as { projectPath: string; cwd: string | null; fromBranch?: string } | null,
  newSessionPrompt: null as { text: string; nonce: number; team?: true } | null,
};
const { createChat, createQuickChat, selectSession, takeNewSessionPrompt } = vi.hoisted(() => ({
  createChat: vi.fn(),
  createQuickChat: vi.fn(),
  selectSession: vi.fn(),
  takeNewSessionPrompt: vi.fn(),
}));
vi.mock("@/lib/sessions", () => ({
  useSessionStore: () => ({ ...store, workspaces: {} }),
  createQuickChat,
  createChat,
  refreshHarnesses: vi.fn(async () => {}),
  refreshWorkspaces: vi.fn(async () => {}),
  addProject: vi.fn(),
  clearNewSessionPreset: vi.fn(() => { store.newSessionPreset = null; }),
  linkSessionIssue: vi.fn(async () => {}),
  selectProject: vi.fn(),
  selectProjectInSidebar: vi.fn(),
  selectSession,
  startSessionIn: vi.fn((projectPath: string, cwd: string | null, fromBranch?: string) => {
    store.newSessionPreset = { projectPath, cwd, ...(fromBranch ? { fromBranch } : {}) };
  }),
  takeNewSessionPrompt: (nonce?: number) => {
    takeNewSessionPrompt(nonce);
    if (store.newSessionPrompt && (nonce === undefined || store.newSessionPrompt.nonce === nonce)) {
      store.newSessionPrompt = null;
    }
  },
  upsertSession: vi.fn(),
}));

const { NewSessionView } = await import("./NewSessionView");
const { forgetAgentAccounts } = await import("@/lib/useSessionAgent");

const created = { id: "session-1", tabs: [{ id: "tab-1" }] } as SessionEntry;

beforeEach(() => {
  savedAgent.favourites = [];
  savedAgent.lastAgent = "claude";
  savedAgent.lastMode = "bypassPermissions";
  forgetAgentAccounts();
  dragDropListener.mockReset();
  dragDropListener.mockResolvedValue(vi.fn());
  invoke.mockReset();
  invoke.mockImplementation(async (cmd: string, args: { paths: string[] }) => {
    if (cmd === "check_agent_readiness") return { state: "ready", checkedAt: null, version: null };
    if (cmd === "work_status") return { branch: "main", defaultBranch: "main" };
    if (cmd === "create_session") return created;
    if (cmd === "inspect_attachments") return inspected(args.paths);
    if (cmd === "read_image_file") return { name: "shot.png", mediaType: "image/png", data: "AQID" };
    throw new Error(`unexpected command ${cmd}`);
  });
  openDialog.mockReset();
  createQuickChat.mockReset();
  createQuickChat.mockResolvedValue({ id: "quick-1", kind: "quick", tabs: [{ id: "quick-tab" }] });
  createChat.mockReset();
  createChat.mockResolvedValue(created);
  selectSession.mockReset();
  takeNewSessionPrompt.mockReset();
  store.projects = [project];
  store.harnesses = [harness];
  store.newSessionChat = false;
  store.newSessionSectionId = null;
  store.newSessionPreset = null;
  store.newSessionPrompt = null;
  store.selectedProject = project.path;
  project.kind = "git";
  delete project.issuePipeline;
  delete project.repositorySettings;
  vi.stubGlobal("crypto", { randomUUID: vi.fn(() => "attachment-1") });
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: vi.fn(() => "blob:preview"), revokeObjectURL: vi.fn() }));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** What the runtime finds at picked or dropped paths: a small PNG, unless the name says otherwise. */
function inspected(paths: string[]) {
  return paths.map((path) => {
    const name = path.split("/").pop()!;
    return { path, name, size: 3, mediaType: name.endsWith(".png") ? "image/png" : "text/plain" };
  });
}

function renderView(onCreated = vi.fn()) {
  const utils = render(<NewSessionView onCreated={onCreated} useWorktree={false} onUseWorktreeChange={vi.fn()} />);
  return { ...utils, onCreated };
}

const openPlus = async () => {
  if (!screen.queryByTestId("new-session-plus-popover")) {
    fireEvent.click(screen.getByTestId("new-session-add-context"));
  }
  return screen.findByTestId("new-session-plus-popover");
};
const clickAttach = async () => {
  await openPlus();
  fireEvent.click(screen.getByTestId("new-session-attach-action"));
};
const openStartFromMenu = async () => {
  await openPlus();
  fireEvent.click(screen.getByTestId("start-from-menu-item"));
};

it("keeps the normal prompt border while dictating a new session", () => {
  dictating.mockReturnValueOnce(true);
  const { container } = renderView();
  const box = container.querySelector("textarea")?.closest(".bg-composer");
  expect(box?.className).toContain("border-hairline");
  expect(box?.className).not.toContain("border-destructive");
});

it.each([
  ["/review check the login redirect", "Check the login redirect"],
  ["/plugin:review-pr\nAudit the release build\nInclude docs", "Audit the release build"],
  ["/compact", "Compact"],
  ["/tmp/file.rs needs changes", "/tmp/file.rs needs changes"],
  ["Discuss /review here", "Discuss /review here"],
])("names the session from the task and sends %s unchanged", async (prompt, title) => {
  const { onCreated } = renderView();
  fireEvent.change(screen.getByRole("textbox", { name: "Prompt" }), { target: { value: prompt } });
  fireEvent.click(screen.getByTestId("new-session-create"));
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith("session-1", "tab-1", prompt, []));
  expect(invoke).toHaveBeenCalledWith("create_session", { req: expect.objectContaining({ title }) });
});

describe("new session attachments", () => {
  it("retains the draft and attachment when fresh login preflight refuses creation, then sends once after login", async () => {
    let signedIn = true;
    invoke.mockImplementation(async (cmd: string, args: { paths: string[] }) => {
      if (cmd === "check_agent_readiness") return { state: signedIn ? "ready" : "signed_out", checkedAt: "2026-10-26T14:00:00Z", version: "1.0.0" };
      if (cmd === "work_status") return { branch: "main", defaultBranch: "main" };
      if (cmd === "create_session") return created;
      if (cmd === "inspect_attachments") return inspected(args.paths);
    if (cmd === "read_image_file") return { name: "shot.png", mediaType: "image/png", data: "AQID" };
      throw new Error(`unexpected command ${cmd}`);
    });
    openDialog.mockResolvedValue(["/tmp/shot.png"]);
    const { onCreated } = renderView();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep this task" } });
    await clickAttach();
    await screen.findByTitle("shot.png");
    const start = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
    signedIn = false;
    fireEvent.click(start);
    await screen.findByText(/Your draft is kept and no session has been created/);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep this task");
    expect(screen.getByTitle("shot.png")).toBeTruthy();
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "create_session")).toHaveLength(0);
    expect(onCreated).not.toHaveBeenCalled();
    signedIn = true;
    // One line for the agent; its full setup, with Check again, opens from it.
    expect(screen.getAllByTestId("agent-setup-notice")).toHaveLength(1);
    fireEvent.click(within(screen.getByTestId("agent-setup-notice")).getByRole("button", { name: "Details" }));
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "create_session")).toHaveLength(1);
  });

  it("also preserves a quick-chat draft when login is required", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "check_agent_readiness") return { state: "signed_out", checkedAt: null, version: null };
    });
    render(<NewSessionView quick />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep this question" } });
    const ask = screen.getByRole("button", { name: "Ask" });
    await screen.findByText("Sign in to Claude to start a chat. Your draft is kept.");
    expect(ask.hasAttribute("disabled")).toBe(true);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", metaKey: true });
    expect(createQuickChat).not.toHaveBeenCalled();
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep this question");
  });

  it("sends an image picked from the attach button with the first prompt", async () => {
    openDialog.mockResolvedValue(["/tmp/shot.png"]);
    const { onCreated } = renderView();
    const start = screen.getByRole("button", { name: "Create" });
    expect(start.hasAttribute("disabled")).toBe(true);

    await clickAttach();

    expect(await screen.findByTitle("shot.png")).toBeTruthy();
    expect(invoke).toHaveBeenCalledWith("read_image_file", { path: "/tmp/shot.png" });
    await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));

    fireEvent.click(start);

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("session-1", "tab-1", "", [{ mediaType: "image/png", data: "AQID", name: "shot.png" }]));
    expect(invoke).toHaveBeenCalledWith("create_session", expect.objectContaining({ req: expect.objectContaining({ projectPath: project.path, title: "" }) }));
    expect(screen.queryByTitle("shot.png")).toBeNull();
  });

  it("hands a picked file that is not an image to onCreated, to be stored once the session exists (PRO-290)", async () => {
    openDialog.mockResolvedValue(["/tmp/notes.md", "/tmp/shot.png"]);
    const { onCreated } = renderView();
    await clickAttach();
    expect(await screen.findByTitle("notes.md")).toBeTruthy();
    expect(await screen.findByTitle("shot.png")).toBeTruthy();
    expect(screen.getByTestId("attachment-summary").textContent).toBe("2 attached");
    const start = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(
      "session-1", "tab-1", "",
      [{ mediaType: "image/png", data: "AQID", name: "shot.png" }],
      [{ name: "notes.md", path: "/tmp/notes.md" }],
    ));
    // Nothing is stored before the session exists: the shell stores them on its first send.
    expect(invoke.mock.calls.some(([cmd]) => cmd === "store_attachments")).toBe(false);
    expect(screen.queryByTitle("notes.md")).toBeNull();
  });

  it("attaches a pasted image", async () => {
    const { container } = renderView();
    const image = new File([new Uint8Array([1, 2, 3])], "paste.png", { type: "image/png" });
    const frame = container.querySelector("textarea")!.parentElement!;

    fireEvent.paste(frame, { clipboardData: { files: [image] } });

    expect(await screen.findByTitle("paste.png")).toBeTruthy();
  });

  it("shows the drop target and attaches a file dropped on the window", async () => {
    renderView();
    await waitFor(() => expect(dragDropListener).toHaveBeenCalledOnce());
    const onDrag = dragDropListener.mock.calls[0][0] as (e: { payload: { type: string; paths?: string[] } }) => Promise<void>;

    await onDrag({ payload: { type: "enter" } });
    expect(await screen.findByText("Drop files to attach")).toBeTruthy();

    await onDrag({ payload: { type: "drop", paths: ["/tmp/shot.png"] } });
    expect(await screen.findByTitle("shot.png")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("Drop files to attach")).toBeNull());
  });
});


describe("folder projects", () => {
  it("starts in the folder despite a saved worktree preference", async () => {
    project.kind = "folder";
    render(<NewSessionView />);
    expect(screen.getByText("No Git")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Inspect this folder" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("create_session", expect.objectContaining({ req: expect.objectContaining({
      projectPath: project.path, useWorktree: false, worktreeName: null, cwd: null,
    }) })));
    expect(invoke.mock.calls.some(([cmd]) => cmd === "preview_workspace_name" || cmd === "work_status")).toBe(false);
  });

  it("opens a folder from the new-session project picker", async () => {
    const sessions = await import("@/lib/sessions");
    vi.mocked(sessions.addProject).mockResolvedValue({ path: "/tmp/empty-folder", name: "empty-folder", kind: "folder" });
    openDialog.mockResolvedValue("/tmp/empty-folder");
    renderView();
    fireEvent.keyDown(screen.getByRole("button", { name: /raccoon/ }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Add a project/ }));
    await waitFor(() => expect(sessions.addProject).toHaveBeenCalledWith("/tmp/empty-folder"));
    // The new project's own new-session view, as from the start screen.
    await waitFor(() => expect(sessions.startSessionIn).toHaveBeenCalledWith("/tmp/empty-folder", null));
  });

  it("orders projects alphabetically ascending by default and filters them with the project search bar", async () => {
    const sessions = await import("@/lib/sessions");
    store.projects = [
      { path: "/tmp/wintermute", name: "wintermute", kind: "git" },
      { path: "/tmp/degenx", name: "degenx-v2", kind: "git" },
      { path: "/tmp/jepa", name: "JEPA", kind: "folder" },
      { path: "/tmp/june", name: "june", kind: "folder" },
      { path: "/tmp/totemv2", name: "totemv2", kind: "git" },
    ];
    store.selectedProject = "/tmp/june";
    renderView();
    fireEvent.click(screen.getByTestId("project-chip"));
    const menu = await screen.findByRole("menu");
    const optionNames = () =>
      [...menu.querySelectorAll('[role="menuitem"][data-project-option]')].map((el) => el.textContent?.trim());
    expect(optionNames()).toEqual(["degenx-v2", "JEPA", "june", "totemv2", "wintermute"]);

    const search = within(menu).getByTestId("project-picker-search");
    expectNoAutocorrect(search);
    await waitFor(() => expect(document.activeElement).toBe(search));

    // Pressing Enter on an empty search box does not switch projects.
    vi.mocked(sessions.selectProject).mockClear();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(sessions.selectProject).not.toHaveBeenCalled();

    fireEvent.change(search, { target: { value: "je" } });
    expect(optionNames()).toEqual(["JEPA"]);

    // Closing and reopening via the chip resets the query and re-focuses the search input.
    fireEvent.click(screen.getByTestId("project-chip"));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.click(screen.getByTestId("project-chip"));
    const reopened = await screen.findByRole("menu");
    const reopenedSearch = within(reopened).getByTestId("project-picker-search") as HTMLInputElement;
    expect(reopenedSearch.value).toBe("");
    await waitFor(() => expect(document.activeElement).toBe(reopenedSearch));

    fireEvent.change(reopenedSearch, { target: { value: "does-not-exist" } });
    expect([...reopened.querySelectorAll('[role="menuitem"][data-project-option]')]).toEqual([]);
    expect(within(reopened).getByTestId("project-picker-empty")).toBeTruthy();

    fireEvent.click(within(reopened).getByRole("button", { name: "Clear project search" }));
    expect([...reopened.querySelectorAll('[role="menuitem"][data-project-option]')].map((el) => el.textContent?.trim())).toEqual(["degenx-v2", "JEPA", "june", "totemv2", "wintermute"]);

    fireEvent.change(reopenedSearch, { target: { value: "totem" } });
    fireEvent.keyDown(reopenedSearch, { key: "Enter" });
    await waitFor(() => expect(sessions.selectProject).toHaveBeenCalledWith("/tmp/totemv2"));
  });

  it("starts Git projects on a new branch, with the branch picker in the tray and worktree/issue/start-from tucked in +", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "preview_workspace_name") return "quiet-fox";
      if (cmd === "work_status") return { isRepo: true, branch: "main", defaultBranch: "main" };
    });
    render(<NewSessionView />);
    const header = screen.getByTestId("new-session-header");
    expect((await within(header).findByRole("button", { name: "Base branch: main" })).textContent).toBe("from main");
    expect(within(header).queryByTestId("issue-chip")).toBeNull();
    expect(within(header).queryByRole("button", { name: "Start from" })).toBeNull();

    const plus = await openPlus();
    expect(within(plus).getByTestId("issue-chip")).toBeTruthy();
    expect(within(plus).getByTestId("start-from-menu-item")).toBeTruthy();
    expect(within(plus).getByRole("switch", { name: "Start on a new branch in a worktree" }).getAttribute("aria-checked")).toBe("true");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("preview_workspace_name", expect.anything()));
    expect(screen.queryByText("No Git")).toBeNull();
  });
});

describe("starting a quick chat", () => {
  it("needs no project: with none attached, a prompt starts a chat in a scratch folder and is sent", async () => {
    store.projects = [];
    store.selectedProject = null;
    const onCreated = vi.fn();
    render(<NewSessionView quick compact onCreated={onCreated} />);
    const prompt = screen.getByPlaceholderText("Ask anything, @ to mention, / for actions");
    const start = screen.getByRole("button", { name: "Ask" });
    expect(start.hasAttribute("disabled")).toBe(true);
    // Nothing about projects or worktrees is offered.
    expect(screen.queryByText("Choose project")).toBeNull();
    expect(screen.queryByText(/New worktree/)).toBeNull();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.getByRole("button", { name: "Working directory" }).textContent).toContain("Scratch folder");

    fireEvent.change(prompt, { target: { value: "What is a monad?\nIn one paragraph." } });
    await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
    fireEvent.click(start);

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("quick-1", "quick-tab", "What is a monad?\nIn one paragraph.", []));
    expect(createQuickChat).toHaveBeenCalledWith({ title: "What is a monad?", cwd: null, tab: { harness: "claude", model: "", effort: null, permissionMode: "bypassPermissions" } });
    expect(selectSession).toHaveBeenCalledWith("quick-1");
    // Only local transcription preferences, agent readiness and the agent's
    // accounts (#980) were read; no project session was made, and no git was read.
    expect(invoke.mock.calls.map(([command]) => command).sort()).toEqual(["agent_accounts_list", "check_agent_readiness", "check_agent_readiness", "swarm_get_sticky", "transcription_personalization_load"]);
  });

  it("can be pointed at a folder first, which is passed as the working directory and not added as a project", async () => {
    openDialog.mockResolvedValue("/Users/me/notes");
    const { addProject } = await import("@/lib/sessions");
    vi.mocked(addProject).mockClear();
    render(<NewSessionView quick onCreated={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Working directory" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Choose folder…" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Working directory" }).textContent).toContain("notes"));
    expect(openDialog).toHaveBeenCalledWith(expect.objectContaining({ directory: true }));

    fireEvent.change(screen.getByPlaceholderText("Ask anything, @ to mention, / for actions"), { target: { value: "Summarise these" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Ask" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    await waitFor(() => expect(createQuickChat).toHaveBeenCalledWith(expect.objectContaining({ cwd: "/Users/me/notes" })));
    expect(addProject).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalledWith("create_session", expect.anything());
  });

  it("says what went wrong and keeps the prompt when the chat cannot be created", async () => {
    createQuickChat.mockRejectedValue(new Error("Not a directory: /nope"));
    const onCreated = vi.fn();
    render(<NewSessionView quick onCreated={onCreated} />);
    const prompt = screen.getByPlaceholderText("Ask anything, @ to mention, / for actions") as HTMLTextAreaElement;
    fireEvent.change(prompt, { target: { value: "hello" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Ask" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Ask" }));
    expect(await screen.findByText("Not a directory: /nope")).toBeTruthy();
    expect(prompt.value).toBe("hello");
    expect(onCreated).not.toHaveBeenCalled();
  });
});

describe("autocorrect in the new-session prompt (#525)", () => {
  afterEach(() => {
    autocorrect.on = false;
  });

  function turnAutocorrect(on: boolean) {
    act(() => {
      autocorrect.on = on;
      for (const listener of autocorrect.listeners) listener();
    });
  }

  it("leaves what is typed alone while the setting is off, and follows it at once when it changes", () => {
    renderView();
    const prompt = document.querySelector<HTMLTextAreaElement>("[data-new-session-prompt]")!;
    expect([prompt.getAttribute("spellcheck"), prompt.getAttribute("autocorrect"), prompt.getAttribute("autocapitalize")]).toEqual(["false", "off", "off"]);

    turnAutocorrect(true);
    expect(["spellcheck", "autocorrect", "autocapitalize"].filter((name) => prompt.hasAttribute(name))).toEqual([]);

    turnAutocorrect(false);
    expect(prompt.getAttribute("spellcheck")).toBe("false");
  });
});

it("launches a non-issue branch with project automation defaults and the handoff brief", async () => {
  const { DEFAULT_PIPELINE_SETTINGS } = await import("@/lib/issuePipeline");
  project.issuePipeline = { ...DEFAULT_PIPELINE_SETTINGS, autoMerge: true, resolveConflicts: true };
  invoke.mockImplementation(async (command: string) => {
    if (command === "preview_workspace_name") return "quiet-fox";
    if (command === "work_status") return { isRepo: true, branch: "main", defaultBranch: "main" };
    if (command === "create_session") return created;
    if (command === "issue_pipeline_stand_by") return { pipeline: { id: "p1", resolveConflicts: true, standby: true }, authorBrief: "HANDOFF BRIEF" };
    if (command === "issue_pipeline_set_resolve_conflicts") return { id: "p1", resolveConflicts: true };
    throw new Error(`Unexpected command ${command}`);
  });
  const onCreated = vi.fn();
  render(<NewSessionView onCreated={onCreated} />);
  fireEvent.click(screen.getByTestId("auto-pr"));
  expect((await screen.findByTestId("auto-pr-merge")).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByTestId("auto-pr-resolve").getAttribute("aria-checked")).toBe("true");
  fireEvent.keyDown(screen.getByTestId("auto-pr-menu"), { key: "Escape" });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Improve the parser" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("issue_pipeline_stand_by", { sessionId: "session-1", tabId: "tab-1" }));
  expect(onCreated).toHaveBeenCalledWith("session-1", "tab-1", "Improve the parser\n\nHANDOFF BRIEF", []);
});

it("starts a branch with both switches on, and one started from an issue picked here too", async () => {
  const issue = {
    provider: "github", id: "700", identifier: "#700", number: 700, title: "Merge issue sessions when green",
    url: "https://example.test/issues/700", state: "OPEN", stateType: "open", labels: [], updatedAt: "2026-11-01T00:00:00Z", body: "Turn both on.",
  };
  invoke.mockImplementation(async (command: string) => {
    if (command === "preview_workspace_name") return "700-merge-issue-sessions";
    if (command === "work_status") return { isRepo: true, branch: "main", defaultBranch: "main" };
    if (command === "issues_list") return [issue];
    if (command === "issue_comments") return { comments: [], nextCursor: null };
    if (command === "create_session") return created;
    if (command === "issue_pipeline_start") return { pipeline: { id: "p1", resolveConflicts: false }, authorBrief: "HANDOFF BRIEF" };
    if (command === "issue_pipeline_set_resolve_conflicts") return { id: "p1", resolveConflicts: true };
    throw new Error(`Unexpected command ${command}`);
  });
  render(<NewSessionView onCreated={vi.fn()} />);
  const switches = async () => {
    fireEvent.click(screen.getByTestId("auto-pr"));
    return [await screen.findByTestId("auto-pr-resolve"), screen.getByTestId("auto-pr-merge")].map((toggle) => toggle.getAttribute("aria-checked"));
  };
  const closeOptions = () => fireEvent.keyDown(screen.getByTestId("auto-pr-menu"), { key: "Escape" });
  expect(await switches()).toEqual(["true", "true"]);
  closeOptions();

  await openStartFromMenu();
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Issues" }), { button: 0 });
  fireEvent.click(await screen.findByRole("option", { name: /Merge issue sessions when green/ }));
  await screen.findByTestId("picked-issue");
  expect(await switches()).toEqual(["true", "true"]);
  closeOptions();
  await waitFor(() => expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("issue_pipeline_start", { sessionId: "session-1", tabId: "tab-1", autoMerge: true, resolveConflicts: true }));
  // This runtime answered that it had not taken it, as one from before it could does.
  expect(invoke).toHaveBeenCalledWith("issue_pipeline_set_resolve_conflicts", { id: "p1", value: true });
});

it("opening the main window preserves an unsent initial prompt in the source view", async () => {
  const view = render(<NewSessionView quick compact />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "An initial prompt I have not sent" } });
  invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
    if (cmd === "chat_window_open_in_main" && args.closeSource !== false) view.unmount();
  });
  const { openChatWindowInMain } = await import("@/lib/chatWindowHandoff");
  await act(async () => { await openChatWindowInMain("", null); });
  expect(screen.getByRole("textbox")).toHaveProperty("value", "An initial prompt I have not sent");
  expect(invoke).toHaveBeenCalledWith("chat_window_open_in_main", { sessionId: "", tabId: null, closeSource: false });
});

describe("one new-chat composer (PRO-173)", () => {
  it.each([false, true])("hides ready agent diagnostics, paths, and legacy footer bar (quick=%s)", async (quick) => {
    const path = "/Users/example/.local/bin/claude";
    store.harnesses = [{ ...harness, path }];
    render(<NewSessionView quick={quick} />);
    // The executable path is also absent while the initial check is pending.
    expect(screen.queryByText(path)).toBeNull();
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Claude · Bypass"));
    expect(screen.queryByRole("region", { name: "Claude setup" })).toBeNull();
    expect(screen.queryByText("Ready · local login found")).toBeNull();
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    expect(screen.queryByTestId("new-session-footer")).toBeNull();
    expect(screen.queryByText(path)).toBeNull();
    expect(screen.getByRole("textbox")).toBeTruthy();
  });

  it("updates setup and enables the installed agent after returning from Terminal without Check again (PRO-170)", async () => {
    store.harnesses = [{ ...harness, id: "codex", name: "Codex", available: false }];
    let readiness = "missing";
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((command, args) => command === "check_agent_readiness"
      ? Promise.resolve({ state: readiness, checkedAt: null, version: null })
      : original(command, args));
    renderView();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep this draft" } });
    await screen.findByText("Install Codex to start a chat. Your draft is kept.");

    readiness = "signed_out";
    act(() => window.dispatchEvent(new Event("focus")));
    await screen.findByText("Sign in to Codex to start a chat. Your draft is kept.");
    expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(true);

    readiness = "ready";
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Codex · Bypass"));
    expect(screen.queryByRole("region", { name: "Codex setup" })).toBeNull();
    expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(false);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep this draft");
    expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
    expect(createQuickChat).not.toHaveBeenCalled();
  });

  it("submits a sidebar draft as an ordinary chat, preserving retention and Chats linking", async () => {
    store.newSessionChat = true;
    store.projects = [];
    const { onCreated } = renderView();
    expect(createChat).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep this conversation" } });
    const send = screen.getByRole("button", { name: "Ask" });
    await waitFor(() => expect(send.hasAttribute("disabled")).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
    expect(createQuickChat).not.toHaveBeenCalled();
    expect(createChat).toHaveBeenCalledWith({ title: "Keep this conversation", cwd: null, tab: { harness: "claude", model: "", effort: null, permissionMode: "bypassPermissions" } });
  });

  it("does not substitute another project if the explicit destination disappears", async () => {
    store.newSessionPreset = { projectPath: "/repos/removed", cwd: "/repos/removed/worktrees/task" };
    renderView();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Continue the task" } });
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Claude · Bypass"));
    expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: project.name })).toBeNull();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Enter", metaKey: true });
    expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
  });

  it("keeps the advertised source when New branch is selected again", async () => {
    store.newSessionPreset = { projectPath: project.path, cwd: null, fromBranch: "feature/login" };
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((command, args) => command === "preview_workspace_name" ? Promise.resolve("login-work")
      : command === "list_branches" ? Promise.resolve([]) : original(command, args));
    const { rerender, onCreated } = renderView();
    await openStartFromMenu();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Branches" }), { button: 0 });
    fireEvent.click(await screen.findByRole("option", { name: /New branch.*from feature\/login/ }));
    rerender(<NewSessionView onCreated={onCreated} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Fix login" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledWith("create_session", { req: expect.objectContaining({ projectPath: project.path, baseRef: "feature/login", useWorktree: true, cwd: null }) });
  });

  it("replaces the source preset when another existing branch is chosen", async () => {
    store.newSessionPreset = { projectPath: project.path, cwd: null, fromBranch: "feature/login" };
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((command, args) => command === "preview_workspace_name" ? Promise.resolve("other-work")
      : command === "list_branches" ? Promise.resolve([{ name: "feature/other", remote: false }]) : original(command, args));
    const { rerender, onCreated } = renderView();
    await openStartFromMenu();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Branches" }), { button: 0 });
    fireEvent.click(await screen.findByRole("option", { name: "feature/other New worktree" }));
    rerender(<NewSessionView onCreated={onCreated} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Continue other work" } });
    const create = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(create.hasAttribute("disabled")).toBe(false));
    fireEvent.click(create);
    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledWith("create_session", { req: expect.objectContaining({
      projectPath: project.path, checkoutBranch: "feature/other", baseRef: null, useWorktree: true, cwd: null,
    }) });
  });

  it.each([
    [false, "signed_out", "signed_out", null], [true, "signed_out", "signed_out", null],
    [false, "ready", "signed_out", "Claude"], [true, "ready", "signed_out", "Claude"],
    [false, "signed_out", "ready", "Codex"], [true, "signed_out", "ready", "Codex"],
    [false, "ready", "ready", "Claude"], [true, "ready", "ready", "Claude"],
  ] as const)("projectless=%s, Claude=%s, Codex=%s selects %s without creating a session", async (projectless, claude, codex, chosen) => {
    store.harnesses = [harness, { ...harness, id: "codex", name: "Codex" }];
    store.newSessionChat = projectless;
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((command, args) => command === "check_agent_readiness"
      ? Promise.resolve({ state: args.harness === "codex" ? codex : claude, checkedAt: null, version: null })
      : original(command, args));
    renderView();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Keep this draft" } });
    if (chosen) {
      await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe(`${chosen} · Bypass`));
      expect(screen.getByRole("button", { name: projectless ? "Ask" : "Create" }).hasAttribute("disabled")).toBe(false);
    } else {
      // One notice, for the agent the chat would start with, never a card per agent.
      await screen.findByText("Sign in to Claude to start a chat. Your draft is kept.");
      expect(screen.getAllByTestId("agent-setup-notice")).toHaveLength(1);
      expect(screen.getByRole("button", { name: projectless ? "Ask" : "Create" }).hasAttribute("disabled")).toBe(true);
    }
    expect(createQuickChat).not.toHaveBeenCalled();
    expect(createChat).not.toHaveBeenCalled();
    expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("Keep this draft");
  });

  it("sends a branch preset only with the first prompt, even with a saved in-place preference", async () => {
    store.newSessionPreset = { projectPath: project.path, cwd: null, fromBranch: "feature/login" };
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((command, args) => command === "preview_workspace_name" ? Promise.resolve("login-work") : original(command, args));
    const { onCreated } = renderView();
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Claude · Bypass"));
    expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Fix login" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledWith("create_session", { req: expect.objectContaining({ projectPath: project.path, baseRef: "feature/login", useWorktree: true, cwd: null }) });
  });
});

it.each([null, "release"])("starts a selected PR in its own worktree and keeps the prompt and section (%s)", async (sectionId) => {
  store.newSessionSectionId = sectionId;
  Element.prototype.scrollIntoView = vi.fn();
  invoke.mockImplementation(async (command: string) => {
    if (command === "check_agent_readiness") return { state: "ready", checkedAt: null, version: null };
    if (command === "preview_workspace_name") return "pr-12-parser";
    if (command === "work_status") return { isRepo: true, branch: "main", defaultBranch: "main" };
    if (command === "list_branches") return [];
    if (command === "pr_search") return [{ number: 12, title: "Fix parser", author: "alice", state: "OPEN", url: "https://github.com/acme/app/pull/12" }];
    if (command === "create_session") return created;
    throw new Error(`Unexpected command ${command}`);
  });
  const onCreated = vi.fn();
  render(<NewSessionView onCreated={onCreated} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Check the edge cases" } });
  await openStartFromMenu();
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Pull requests" }), { button: 0 });
  fireEvent.click(await screen.findByRole("option", { name: /#12 Fix parser/ }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(onCreated).toHaveBeenCalled());
  expect(invoke).toHaveBeenCalledWith("create_session", { req: expect.objectContaining({ checkoutPr: 12, checkoutBranch: null, baseRef: null, cwd: null, useWorktree: true }) });
  expect(invoke.mock.calls.find(([command]) => command === "create_session")?.[1].req.sectionId).toBe(sectionId ?? undefined);
  expect(onCreated.mock.calls[0][2]).toBe("Check the edge cases\n\nContinue work on pull request #12: Fix parser\nhttps://github.com/acme/app/pull/12");
});

it.each([false, true])("starts a fork's pull request asking first and with Auto PR off, unless the person picks another mode there (%s)", async (picksBypass) => {
  Element.prototype.scrollIntoView = vi.fn();
  const forked = { ...created, outsideCode: "sam/app", outsideCodeHeld: true, tabs: created.tabs.map((tab) => ({ ...tab, permissionMode: "manual" })) };
  invoke.mockImplementation(async (command: string) => {
    if (command === "check_agent_readiness") return { state: "ready", checkedAt: null, version: null };
    if (command === "preview_workspace_name") return "pr-12-parser";
    if (command === "work_status") return { isRepo: true, branch: "main", defaultBranch: "main" };
    if (command === "list_branches") return [];
    if (command === "pr_search") return [{ number: 12, title: "Fix parser", author: "sam", state: "OPEN", url: "https://github.com/acme/app/pull/12", headRepository: "sam/app" }];
    if (command === "create_session") return forked;
    if (command === "set_tab_permission_mode") return undefined;
    throw new Error(`Unexpected command ${command}`);
  });
  const onCreated = vi.fn();
  render(<NewSessionView onCreated={onCreated} />);
  expect(screen.queryByTestId("outside-code-start")).toBeNull();
  await openStartFromMenu();
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Pull requests" }), { button: 0 });
  fireEvent.click(await screen.findByRole("option", { name: /#12 Fix parser/ }));
  expect((await screen.findByTestId("outside-code-start")).textContent).toContain("This is code from sam/app.");
  if (picksBypass) {
    const { mouseClick } = await import("@/test/press");
    mouseClick(screen.getByTestId("new-session-permission-mode"));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Bypass/ }));
    const { chooseMode } = await import("@/lib/dialogs");
    // The dialog that warns of it calls back once the person agrees.
    act(() => vi.mocked(chooseMode).mock.lastCall![2]("bypassPermissions"));
  }
  await waitFor(() => expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(false));
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(onCreated).toHaveBeenCalled());
  const request = invoke.mock.calls.find(([command]) => command === "create_session")?.[1].req;
  expect(request).toMatchObject({ checkoutPr: 12, tab: { permissionMode: picksBypass ? "bypassPermissions" : "manual" } });
  // The runtime starts it asking either way; only the person's own pick is set after it.
  expect(invoke.mock.calls.filter(([command]) => command === "set_tab_permission_mode").map(([, args]) => args.mode)).toEqual(picksBypass ? ["bypassPermissions"] : []);
  expect(invoke.mock.calls.some(([command]) => /pipeline/.test(command))).toBe(false);
});

it("allows Tab and starts with the literal issue number on Enter when PR search has no match", async () => {
  Element.prototype.scrollIntoView = vi.fn();
  const original = invoke.getMockImplementation()!;
  invoke.mockImplementation((command, args) => command === "pr_search" ? Promise.resolve([]) : original(command, args));
  const { onCreated } = renderView();
  const field = screen.getByRole("textbox");
  fireEvent.change(field, { target: { value: "fix #45" } });
  await screen.findByText("No matching pull requests");
  expect(fireEvent.keyDown(field, { key: "Tab" })).toBe(true);
  expect(onCreated).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(false));
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
  expect(onCreated.mock.calls[0][2]).toBe("fix #45");
  expect(invoke.mock.calls.some(([command]) => command === "pr_attach")).toBe(false);
});

describe("the new-session box as designed (PRO-396)", () => {
  const withStartFrom = () => {
    Element.prototype.scrollIntoView = vi.fn();
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((command, args) => {
      if (command === "preview_workspace_name") return Promise.resolve("quiet-fox");
      if (command === "pr_search") return Promise.resolve([{ number: 781, title: "Per-project setup and run scripts", author: "alex-kim", state: "OPEN", head: "raccoon/project-scripts", checks: [{ name: "ci", state: "failure" }] }]);
      if (command === "list_branches") return Promise.resolve([{ name: "main", remote: false, current: true }, { name: "release/0.9", remote: false, current: false }]);
      if (command === "search_files") return Promise.resolve([{ path: "src/components/chat/AskCards.tsx", name: "AskCards.tsx", score: 1 }]);
      if (command === "issues_list") return Promise.resolve([]);
      return original(command, args);
    });
  };

  it("lists pull requests under the caret, outside the box, so typing # never moves the prompt", async () => {
    withStartFrom();
    render(<NewSessionView />);
    const field = screen.getByRole("textbox");
    const box = field.closest("[data-composer-box]")!;
    const before = [...field.parentElement!.children].indexOf(field);
    fireEvent.change(field, { target: { value: "Fix the failing archive test on #78" } });
    const row = await screen.findByRole("option", { name: "#781 Per-project setup and run scripts checks failing" });
    const list = screen.getByTestId("pr-mention-popover");
    expect(box.contains(list)).toBe(false);
    expect([...field.parentElement!.children].indexOf(field)).toBe(before);
    expect(screen.getByTestId("pr-mention-query").textContent).toBe("#78");
    expect(row.querySelector("[data-pr-state]")?.getAttribute("data-pr-state")).toBe("failing");
    expect(list.textContent).toContain("Adds the PR’s title, description and diff as a context file.");
  });

  it("shows a picked pull request as a chip in the header, and Escape in the prompt or its × takes it back", async () => {
    withStartFrom();
    render(<NewSessionView />);
    const pick = async () => {
      await openStartFromMenu();
      // It opens on Pull requests.
      expect(screen.getByRole("tab", { name: "Pull requests" }).getAttribute("aria-selected")).toBe("true");
      fireEvent.click(await screen.findByRole("option", { name: /#781 Per-project setup/ }));
      return screen.findByTestId("picked-pr");
    };
    const chip = await pick();
    expect(chip.textContent).toBe("#781 Per-project setup and run scripts");
    expect(chip.closest("[data-testid=new-session-header]")).toBeTruthy();
    // The pull request names its own branch: no base branch to choose, and no second row above the prompt.
    expect(screen.queryByTestId("base-branch-chip")).toBeNull();
    expect(screen.getByRole("textbox").parentElement!.querySelector("[data-testid=picked-pr]")).toBeNull();
    expect(fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" })).toBe(false);
    expect(screen.queryByTestId("picked-pr")).toBeNull();
    expect(screen.getByTestId("base-branch-chip")).toBeTruthy();
    // With nothing picked, Escape is left to whatever closes the form.
    expect(fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" })).toBe(true);

    await pick();
    fireEvent.click(screen.getByRole("button", { name: "Remove pull request" }));
    expect(screen.queryByTestId("picked-pr")).toBeNull();
  });

  it("opens Start from on Issues from the + popover menu", async () => {
    withStartFrom();
    render(<NewSessionView />);
    await openPlus();
    fireEvent.click(screen.getByTestId("issue-chip"));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Issues" }).getAttribute("aria-selected")).toBe("true"));
  });

  it("chooses the branch a new worktree starts from on the from chip", async () => {
    withStartFrom();
    const { startSessionIn } = await import("@/lib/sessions");
    const view = render(<NewSessionView />);
    fireEvent.click(await screen.findByRole("button", { name: "Base branch: main" }));
    const main = await screen.findByRole("option", { name: "main default branch" });
    expect(within(main).getByLabelText("Chosen")).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: "release/0.9" }));
    expect(startSessionIn).toHaveBeenLastCalledWith(project.path, null, "release/0.9");
    view.rerender(<NewSessionView />);
    expect(screen.getByRole("button", { name: "Base branch: release/0.9" }).textContent).toBe("from release/0.9");
  });

  it("turns the worktree off and on from the + popover menu", async () => {
    const { startSessionIn } = await import("@/lib/sessions");
    vi.mocked(startSessionIn).mockClear();
    withStartFrom();
    const view = render(<NewSessionView />);
    await openPlus();
    fireEvent.click(screen.getByRole("switch", { name: "Start on a new branch in a worktree" }));
    view.rerender(<NewSessionView />);
    expect(screen.queryByTestId("base-branch-chip")).toBeNull();
    // Switched where it was pressed: opening the project afresh would leave Home for a form where it is still on.
    expect(startSessionIn).not.toHaveBeenCalled();
    await openPlus();
    const copy = screen.getByRole("switch", { name: "Start on a new branch in a worktree" });
    expect(copy.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(copy);
    expect(copy.getAttribute("aria-checked")).toBe("true");
    expect(startSessionIn).not.toHaveBeenCalled();
  });

  it("takes back a base branch the form was opened with when the worktree is turned off", async () => {
    const { startSessionIn } = await import("@/lib/sessions");
    withStartFrom();
    store.newSessionPreset = { projectPath: project.path, cwd: null, fromBranch: "release/0.9" } as typeof store.newSessionPreset;
    render(<NewSessionView />);
    await openPlus();
    fireEvent.click(screen.getByRole("switch", { name: "Start on a new branch in a worktree" }));
    expect(startSessionIn).toHaveBeenCalledWith(project.path, null, undefined);
  });

  it("starts a file mention from the + popover menu and writes the picked path", async () => {
    withStartFrom();
    render(<NewSessionView />);
    const field = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "Show the diff in" } });
    await openPlus();
    fireEvent.click(screen.getByTestId("new-session-mention-trigger"));
    expect(field.value).toBe("Show the diff in @");
    const hit = await screen.findByRole("option", { name: "src/components/chat/AskCards.tsx" });
    expect(invoke).toHaveBeenCalledWith("search_files", { cwd: project.path, query: "", limit: 30 });
    expect(field.closest("[data-composer-box]")!.contains(hit)).toBe(false);
    fireEvent.keyDown(field, { key: "Enter" });
    expect(field.value).toBe("Show the diff in @src/components/chat/AskCards.tsx ");
    expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
  });

  it("keeps permissions on their own button, and in no second place", async () => {
    render(<NewSessionView />);
    expect(screen.getByTestId("agent-menu").textContent).not.toContain("Bypass");
    expect(screen.getByTestId("new-session-permission-mode").textContent).toContain("Full access");
    await openPlus();
    expect(within(screen.getByTestId("new-session-plus-popover")).queryByRole("radiogroup")).toBeNull();
    expect(screen.getByTestId("new-session-create").getAttribute("aria-label")).toBe("Create");
  });

  it("keeps the unified permission mode dropdown visible in the bottom row for every mode", async () => {
    const { chooseMode } = await import("@/lib/dialogs");
    savedAgent.lastMode = "plan";
    const { unmount } = render(<NewSessionView />);
    const toolbar = screen.getByTestId("new-session-toolbar");
    const chip = within(toolbar).getByTestId("new-session-permission-mode");
    // This file stubs the mode list down to Bypass, so the label is the mode id as the agent reports it.
    expect(chip.getAttribute("aria-label")).toMatch(/^Permission mode: plan$/i);
    expect(chip.getAttribute("data-bypass-active")).toBe("false");
    const { mouseClick } = await import("@/test/press");
    mouseClick(chip);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Bypass/ }));
    expect(chooseMode).toHaveBeenCalledWith("claude", "bypassPermissions", expect.any(Function));
    unmount();

    savedAgent.lastMode = "manual";
    const view = render(<NewSessionView />);
    expect(screen.getByTestId("new-session-permission-mode").getAttribute("data-bypass-active")).toBe("false");
    view.unmount();

    savedAgent.lastMode = "bypassPermissions";
    render(<NewSessionView />);
    const bypassChip = screen.getByTestId("new-session-permission-mode");
    expect(bypassChip.getAttribute("data-bypass-active")).toBe("true");
    expect(within(bypassChip).getByTestId("new-session-permission-mode-label").textContent).toBe("Full access");
  });

  it("says what stands in the way inside the box, not under it, with no legacy footer", async () => {
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "check_agent_readiness") return { state: "signed_out", checkedAt: null, version: null };
    });
    render(<NewSessionView />);
    const note = await screen.findByText("Sign in to Claude to start a chat. Your draft is kept.");
    expect(note.closest("[data-composer-box]")).toBeTruthy();
    const box = screen.getByRole("textbox").closest("[data-composer-box]")!;
    expect(box.nextElementSibling).toBe(screen.getByTestId("home-starter-prompts"));
    expect(screen.queryByTestId("new-session-footer")).toBeNull();
    expect(box.lastElementChild).toBe(screen.getByTestId("new-session-notices"));
  });
});

it.each([false, true])("waits for PR context before creating a session, unless Escape cancels it (cancel=%s)", async (cancel) => {
  Element.prototype.scrollIntoView = vi.fn();
  let finish!: (path: string) => void;
  const original = invoke.getMockImplementation()!;
  invoke.mockImplementation((command, args) => {
    if (command === "pr_search") return Promise.resolve([{ number: 12, title: "Fix parser", author: "alice", state: "OPEN" }]);
    if (command === "pr_attach") return new Promise<string>((resolve) => { finish = resolve; });
    return original(command, args);
  });
  const { onCreated } = renderView();
  const field = screen.getByRole("textbox");
  fireEvent.change(field, { target: { value: "Review #12" } });
  fireEvent.mouseDown(await screen.findByRole("option", { name: /#12 Fix parser/ }));
  expect(invoke).toHaveBeenCalledWith("pr_attach", expect.objectContaining({ number: 12 }));
  const start = screen.getByRole("button", { name: "Create" });
  expect(start.hasAttribute("disabled")).toBe(true);
  fireEvent.click(start);
  expect(invoke.mock.calls.some(([command]) => command === "create_session")).toBe(false);
  if (cancel) fireEvent.keyDown(field, { key: "Escape" });
  else await act(async () => finish("/context/pr-12.md"));
  await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
  fireEvent.click(start);
  await waitFor(() => expect(onCreated).toHaveBeenCalled());
  expect(onCreated.mock.calls[0][2]).toBe(cancel ? "Review #12" : "Review @/context/pr-12.md ");
  if (cancel) await act(async () => finish("/context/pr-12.md"));
});

describe("new sessions in a personal section", () => {
  it.each([false, true])("includes the section in the creation request (projectless=%s)", async (projectless) => {
    store.newSessionSectionId = "release";
    store.newSessionChat = projectless;
    const { onCreated } = renderView();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Ship the release" } });
    const send = screen.getByRole("button", { name: projectless ? "Ask" : "Create" });
    await waitFor(() => expect(send.hasAttribute("disabled")).toBe(false));
    fireEvent.click(send);
    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
    if (projectless) expect(createChat).toHaveBeenCalledWith(expect.objectContaining({ sectionId: "release" }));
    else expect(invoke).toHaveBeenCalledWith("create_session", expect.objectContaining({ req: expect.objectContaining({ sectionId: "release" }) }));
  });
});

describe("what the new-session view says about the project and the agents (PRO-285)", () => {
  afterEach(() => { delete project.scripts; });

  it("shows the saved setup script's command, true to what runs: by itself, in a new worktree", async () => {
    project.scripts = { setup: "\n  pnpm install\npnpm build\n", archive: "" };
    renderView();
    const line = await screen.findByTestId("setup-script-line");
    expect(line.textContent).toContain("Setup script found");
    expect(line.textContent).toContain("pnpm install …");
    expect(line.textContent).toContain("runs by itself in each new worktree, without asking");
    expect(line.textContent).not.toContain("asks before");
  });

  it("shows no setup line when no setup script is saved", async () => {
    project.scripts = { setup: "  \n", archive: "echo bye" };
    const { rerender } = renderView();
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Claude · Bypass"));
    expect(screen.queryByTestId("setup-script-line")).toBeNull();
    delete project.scripts;
    rerender(<NewSessionView onCreated={vi.fn()} useWorktree={false} onUseWorktreeChange={vi.fn()} />);
    expect(screen.queryByTestId("setup-script-line")).toBeNull();
  });

  it.each(["unknown", "checking"] as const)("shows nothing above the prompt box for Claude and Codex while their logins are %s (#1064)", async (answer) => {
    store.harnesses = [harness, { ...harness, id: "codex", name: "Codex" }];
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((command, args) => command === "check_agent_readiness"
      ? answer === "checking" ? new Promise(() => {}) : Promise.resolve({ state: "unknown", checkedAt: null, version: null })
      : original(command, args));
    renderView();
    if (answer === "unknown") await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Claude · Bypass"));
    else await waitFor(() => expect(invoke.mock.calls.filter(([command]) => command === "check_agent_readiness").length).toBeGreaterThan(0));
    expect(screen.queryByTestId("agent-setup-notice")).toBeNull();
    expect(screen.queryByRole("region", { name: /setup$/ })).toBeNull();
    expect(screen.queryByText(/Checking agents|Checking installation|could not be verified|TerminalX account is optional|Sign in to an agent/)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Sign in|Copy command|Setup guide|Check again/ })).toBeNull();
  });

  it("picks a signed-out Codex from the menu for setup: one compact notice for Codex only, then Codex once it is signed in (#1064)", async () => {
    store.harnesses = [harness, { ...harness, id: "codex", name: "Codex", installable: true, installUrl: "https://example.com/codex" }];
    let codex = "signed_out";
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((command, args) => command === "check_agent_readiness"
      ? Promise.resolve({ state: args.harness === "codex" ? codex : "ready", checkedAt: null, version: null })
      : original(command, args));
    renderView();
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Claude · Bypass"));
    expect(screen.queryByTestId("agent-setup-notice")).toBeNull();

    fireEvent.click(screen.getByTestId("agent-menu"));
    fireEvent.click(await screen.findByTestId("model-picker-agent-codex"));
    const notice = await screen.findByTestId("agent-setup-notice");
    expect(screen.getAllByTestId("agent-setup-notice")).toHaveLength(1);
    expect(notice.textContent).toContain("Codex is signed out.");
    expect(within(notice).getByRole("button", { name: "Sign in to Codex" })).toBeTruthy();
    expect(within(notice).getByRole("button", { name: "Setup guide" })).toBeTruthy();
    // The full setup opens on demand, without the TerminalX account sentence.
    fireEvent.click(within(notice).getByRole("button", { name: "Details" }));
    expect(screen.getByRole("region", { name: "Codex setup" }).textContent).toContain("codex login");
    expect(screen.queryByText(/TerminalX account is optional/)).toBeNull();

    codex = "ready";
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Codex · Bypass"));
    expect(screen.queryByTestId("agent-setup-notice")).toBeNull();
    expect(screen.queryByRole("region", { name: "Codex setup" })).toBeNull();
  });

  it("shows the shared picker in a new session: picking another agent's favourite just changes the selection", async () => {
    store.harnesses = [harness, { ...harness, id: "codex", name: "Codex" }];
    savedAgent.favourites = [{ provider: "codex", model: "gpt-5.4", effort: null, fast: false }];
    renderView();
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Claude · Bypass"));
    fireEvent.click(screen.getByTestId("agent-menu"));
    const favourites = await screen.findByTestId("model-picker-favourites");
    // A new session opens no tab: no "opens in a new tab" mark.
    expect(favourites.querySelector("[data-opens-new-tab]")).toBeNull();
    fireEvent.click(within(favourites).getByTestId("model-picker-favorite-codex-gpt-5.4"));
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Codex · Bypass"));
    expect(invoke).not.toHaveBeenCalledWith("add_tab", expect.anything());
  });

  it("picks a favourite with its keys while the model menu is closed, and says so when the place is empty", async () => {
    store.harnesses = [harness, { ...harness, id: "codex", name: "Codex" }];
    savedAgent.favourites = [{ provider: "claude", model: "opus", effort: null, fast: false }, { provider: "codex", model: "gpt-5.4", effort: null, fast: false }];
    renderView();
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Claude · Bypass"));
    const second = shortcuts.get("composer.favouriteModel2")!;
    expect(second.enabled).toBe(true);
    act(() => { second.handler(); });
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Codex · Bypass"));
    act(() => { shortcuts.get("composer.favouriteModel3")!.handler(); });
    expect(getErrorToasts().map((toast) => toast.title)).toEqual(["No favourite 3 yet"]);
    dismissErrorKey("no-favourite");
    expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Codex · Bypass");
  });

  it.each(["inert", "aria-hidden"])("leaves the favourites' keys without effect while something covers the form (%s)", async (attribute) => {
    store.harnesses = [harness, { ...harness, id: "codex", name: "Codex" }];
    savedAgent.favourites = [{ provider: "codex", model: "gpt-5.4", effort: null, fast: false }];
    const { container } = renderView();
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Claude · Bypass"));
    container.setAttribute(attribute, "true");
    const press = () => act(() => { shortcuts.get("composer.favouriteModel1")!.handler(); });
    press();
    expect(savedAgent.lastAgent).toBe("claude");
    expect(container.querySelector('[data-testid="agent-menu"]')!.getAttribute("title")).toBe("Claude · Bypass");
    container.removeAttribute(attribute);
    press();
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Codex · Bypass"));
  });

  it("keeps the notice and its open details through a re-check when no agent can start (#1064 review)", async () => {
    let release: (() => void) | null = null;
    let held = false;
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((command, args) => command === "check_agent_readiness"
      ? held ? new Promise((resolve) => { release = () => resolve({ state: "signed_out", checkedAt: null, version: null }); })
        : Promise.resolve({ state: "signed_out", checkedAt: null, version: null })
      : original(command, args));
    renderView();
    fireEvent.click(within(await screen.findByTestId("agent-setup-notice")).getByRole("button", { name: "Details" }));
    expect(screen.getByRole("region", { name: "Claude setup" })).toBeTruthy();
    held = true;
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(release).not.toBeNull());
    // The re-check is under way: the last answer still stands, and the open card stays open.
    expect(screen.getByRole("region", { name: "Claude setup" })).toBeTruthy();
    await act(async () => { release!(); });
    expect(screen.getByRole("region", { name: "Claude setup" })).toBeTruthy();
  });

  it("drops an agent picked for setup when dismissed, or when another agent is picked, so a later sign-in never switches the chat (#1064 review)", async () => {
    store.harnesses = [harness, { ...harness, id: "codex", name: "Codex", installable: true, installUrl: "https://example.com/codex" }, { ...harness, id: "antigravity", name: "Antigravity" }];
    let codex = "signed_out";
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation((command, args) => command === "check_agent_readiness"
      ? Promise.resolve({ state: args.harness === "codex" ? codex : "ready", checkedAt: null, version: null })
      : original(command, args));
    renderView();
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Claude · Bypass"));
    const pick = async (name: string) => {
      fireEvent.click(screen.getByTestId("agent-menu"));
      const rail = await screen.findByTestId("model-picker-agent");
      fireEvent.click(within(rail).getByRole("menuitem", { name: new RegExp(`^${name}`), hidden: true }));
      for (const menu of screen.queryAllByRole("menu", { hidden: true }).reverse()) fireEvent.keyDown(menu, { key: "Escape" });
    };

    await pick("Codex");
    fireEvent.click(within(await screen.findByTestId("agent-setup-notice")).getByRole("button", { name: "Dismiss Codex setup" }));
    expect(screen.queryByTestId("agent-setup-notice")).toBeNull();

    await pick("Codex");
    await screen.findByTestId("agent-setup-notice");
    await pick("Antigravity");
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Antigravity · Bypass"));
    expect(screen.queryByTestId("agent-setup-notice")).toBeNull();

    codex = "ready";
    act(() => window.dispatchEvent(new Event("focus")));
    await waitFor(() => expect(invoke.mock.calls.filter(([command, args]) => command === "check_agent_readiness" && args.harness === "codex").length).toBeGreaterThan(1));
    await act(async () => {});
    expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Antigravity · Bypass");
  });

  it("omits the legacy footer bar while selecting the ready agent", async () => {
    const codex = { id: "codex", name: "Codex", available: true, installHint: "" } as HarnessInfo;
    const gemini = { id: "gemini", name: "Gemini", available: true, installHint: "" } as HarnessInfo;
    const aider = { id: "aider", name: "Aider", available: false, installHint: "" } as HarnessInfo;
    store.harnesses = [harness, codex, gemini, aider];
    invoke.mockImplementation(async (cmd: string, args?: { harness?: string }) => {
      if (cmd === "check_agent_readiness") return { state: ({ claude: "ready", codex: "signed_out", gemini: "unknown", aider: "missing" } as Record<string, string>)[args?.harness ?? ""], checkedAt: null, version: null };
      if (cmd === "work_status") return { branch: "main", defaultBranch: "main" };
      return null;
    });
    renderView();
    await waitFor(() => expect(screen.getByTestId("agent-menu").getAttribute("title")).toBe("Claude · Bypass"));
    expect(screen.queryByTestId("new-session-footer")).toBeNull();
    expect(screen.queryByText(/Nothing starts until you press Create/)).toBeNull();
  });
});

const { noteExperimentalSettings, resetExperimentalSettingsForTests } = await import("@/lib/experimentalSettings");
const { useRunViewShown, showRunView } = await import("@/lib/orchestration");
const { PLAN_A_RUN_PROMPT } = await import("@/lib/orchestrateStart");

describe("Orchestrate (PRO-337)", () => {
  const RunShown = () => <output data-testid="run-shown">{String(useRunViewShown("session-1"))}</output>;
  const runsOn = (on: boolean) => noteExperimentalSettings({ nativeCodex: false, orchestratorRuns: on });

  beforeEach(() => {
    resetExperimentalSettingsForTests();
    showRunView("session-1", false);
  });
  afterEach(() => resetExperimentalSettingsForTests());

  // Orchestrate is offered inside the + popover menu.
  const offered = async () => {
    await openPlus();
    return screen.queryByTestId("orchestrate-menu-item");
  };
  const orchestrate = async () => {
    await openPlus();
    fireEvent.click(await screen.findByTestId("orchestrate-menu-item"));
  };

  it("is offered in the + menu for a local git project only while Orchestration runs is on", async () => {
    runsOn(true);
    const first = render(<NewSessionView />);
    expect(await offered()).toBeTruthy();
    first.unmount();

    runsOn(false);
    const off = render(<NewSessionView />);
    expect(await offered()).toBeNull();
    expect(screen.getByRole("button", { name: "Create" })).toBeTruthy();
    off.unmount();

    // A folder has no git to give workers worktrees; a chat and the compact window lead nothing.
    runsOn(true);
    project.kind = "folder";
    const folder = render(<NewSessionView />);
    expect(await offered()).toBeNull();
    folder.unmount();
    project.kind = "git";
    const quick = render(<NewSessionView quick />);
    expect(await offered()).toBeNull();
    quick.unmount();
    render(<NewSessionView compact />);
    expect(await offered()).toBeNull();
  });

  it("starts the session Create would, marked to ask first, with the plan-a-run request last, on its Run tab", async () => {
    runsOn(true);
    const starts: { req: Record<string, unknown>; prompt: string }[] = [];
    for (const button of ["Create", "Plan a run"]) {
      invoke.mockClear();
      const onCreated = vi.fn();
      const view = render(<><NewSessionView onCreated={onCreated} useWorktree={false} onUseWorktreeChange={vi.fn()} /><RunShown /></>);
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Improve the parser" } });
      await waitFor(() => expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(false));
      if (button === "Plan a run") await orchestrate();
      else fireEvent.click(screen.getByRole("button", { name: "Create" }));
      await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
      const [, args] = invoke.mock.calls.find(([command]) => command === "create_session") as [string, { req: Record<string, unknown> }];
      starts.push({ req: args.req, prompt: onCreated.mock.calls[0][2] });
      expect(screen.getByTestId("run-shown").textContent).toBe(String(button === "Plan a run"));
      view.unmount();
    }
    const [plain, orchestrated] = starts;
    expect(plain.req.orchestrate).toBeUndefined();
    expect(orchestrated.req).toEqual({ ...plain.req, orchestrate: true });
    expect(plain.prompt).toBe("Improve the parser");
    expect(orchestrated.prompt).toBe(`Improve the parser\n\n${PLAN_A_RUN_PROMPT}`);
  });

  it("orchestrates an issue picked in Start from…, the request after the issue and the pipeline's brief", async () => {
    runsOn(true);
    Element.prototype.scrollIntoView = vi.fn();
    const issue = {
      provider: "github", id: "700", identifier: "#700", number: 700, title: "Split the settings reads",
      url: "https://example.test/issues/700", state: "OPEN", stateType: "open", labels: [], updatedAt: "2026-11-01T00:00:00Z", body: "Move every read to the typed store.",
    };
    invoke.mockImplementation(async (command: string) => {
      if (command === "check_agent_readiness") return { state: "ready", checkedAt: null, version: null };
      if (command === "preview_workspace_name") return "700-split-the-settings-reads";
      if (command === "work_status") return { isRepo: true, branch: "main", defaultBranch: "main" };
      if (command === "list_branches") return [];
      if (command === "issues_list") return [issue];
      if (command === "issue_comments") return { comments: [], nextCursor: null };
      if (command === "create_session") return created;
      if (command === "issue_pipeline_start") return { pipeline: { id: "p1", resolveConflicts: false }, authorBrief: "HANDOFF BRIEF" };
      if (command === "issue_pipeline_set_resolve_conflicts") return { id: "p1", resolveConflicts: true };
      throw new Error(`Unexpected command ${command}`);
    });
    const onCreated = vi.fn();
    render(<><NewSessionView onCreated={onCreated} /><RunShown /></>);
    await openStartFromMenu();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Issues" }), { button: 0 });
    fireEvent.click(await screen.findByRole("option", { name: /Split the settings reads/ }));
    await screen.findByTestId("picked-issue");
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(false));
    await orchestrate();
    await waitFor(() => expect(onCreated).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledWith("create_session", { req: expect.objectContaining({ orchestrate: true, useWorktree: true, worktreeName: "700-split-the-settings-reads" }) });
    const prompt: string = onCreated.mock.calls[0][2];
    expect(prompt).toContain("Move every read to the typed store.");
    expect(prompt.indexOf("Move every read")).toBeLessThan(prompt.indexOf("HANDOFF BRIEF"));
    expect(prompt.endsWith(`HANDOFF BRIEF\n\n${PLAN_A_RUN_PROMPT}`)).toBe(true);
    expect(screen.getByTestId("run-shown").textContent).toBe("true");
  });
});

// #980: the account New Session starts on.
describe("agent accounts", () => {
  const WORK = "0123456789abcdef";
  const account = (id: string, label: string) => ({ id, agent: "claude", kind: "subscription", label, email: null, plan: null, organization: null, local: id === "local", isDefault: id === "local", missing: false, addedAt: null });
  const answer = (accounts: unknown) => async (cmd: string, args: { paths: string[] }) => {
    if (cmd === "agent_accounts_list") return accounts;
    if (cmd === "check_agent_readiness") return { state: "ready", checkedAt: null, version: null };
    if (cmd === "work_status") return { branch: "main", defaultBranch: "main" };
    if (cmd === "create_session") return created;
    if (cmd === "inspect_attachments") return inspected(args.paths);
    throw new Error(`unexpected command ${cmd}`);
  };
  const start = async () => {
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Fix the login redirect" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Create" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(invoke.mock.calls.some(([cmd]) => cmd === "create_session")).toBe(true));
    return (invoke.mock.calls.find(([cmd]) => cmd === "create_session") as [string, { req: Record<string, unknown> }])[1].req;
  };

  it("asks for no account with only This Mac's login, so the request is as before accounts", async () => {
    invoke.mockImplementation(answer({ agent: "claude", accounts: [account("local", "This Mac's login")], defaultAccount: "local", projectDefaults: {} }));
    renderView();
    await waitFor(() => expect(invoke.mock.calls.some(([cmd]) => cmd === "agent_accounts_list")).toBe(true));
    expect(screen.queryByTestId("agent-account")).toBeNull();
    const req = await start();
    expect(req).not.toHaveProperty("account");
    expect(req.tab).toEqual({ harness: "claude", model: "", effort: null, permissionMode: "bypassPermissions" });
  });

  it("preselects the project's default account and starts the session on it", async () => {
    invoke.mockImplementation(answer({ agent: "claude", accounts: [account("local", "This Mac's login"), account(WORK, "work@example.com · Max")], defaultAccount: "local", projectDefaults: { [project.path]: WORK } }));
    renderView();
    await waitFor(() => expect(screen.getByTestId("agent-account").textContent).toBe("work@example.com · Max"));
    const req = await start();
    expect(req).toMatchObject({ projectPath: project.path, account: WORK });
    // The account goes beside the tab, as the request takes it, not inside it.
    expect(req.tab).not.toHaveProperty("account");
  });

  it("starts a quick chat on the agent's default, not a project's", async () => {
    store.newSessionChat = true;
    invoke.mockImplementation(answer({ agent: "claude", accounts: [account("local", "This Mac's login"), account(WORK, "work@example.com · Max")], defaultAccount: WORK, projectDefaults: { [project.path]: "local" } }));
    render(<NewSessionView onCreated={vi.fn()} useWorktree={false} onUseWorktreeChange={vi.fn()} quick />);
    await waitFor(() => expect(screen.getByTestId("agent-account").textContent).toBe("work@example.com · Max"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "What is a monad?" } });
    const create = screen.getByRole("button", { name: "Ask" });
    await waitFor(() => expect(create.hasAttribute("disabled")).toBe(false));
    fireEvent.click(create);
    await waitFor(() => expect(createQuickChat).toHaveBeenCalled());
    expect(createQuickChat.mock.calls[0][0]).toMatchObject({ account: WORK });
  });
});

describe("repository default base branch (PRO-181)", () => {
  it("shows the repository's configured defaultBaseBranch in new-worktree controls while letting the backend resolve baseRef", async () => {
    project.repositorySettings = { filesToCopy: [], defaultBaseBranch: "origin/develop" };
    invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "check_agent_readiness") return { state: "ready", checkedAt: null, version: null };
      if (cmd === "work_status") return { branch: "main", defaultBranch: "main" };
      if (cmd === "preview_workspace_name") return "fix-login";
      if (cmd === "create_session") return created;
      if (cmd === "agent_accounts_list") return { agent: "claude", accounts: [], defaultAccount: "local", projectDefaults: {} };
      throw new Error(`unexpected command ${cmd}`);
    });
    render(<NewSessionView onCreated={vi.fn()} useWorktree={true} onUseWorktreeChange={vi.fn()} />);

    const header = screen.getByTestId("new-session-header");
    await waitFor(() => expect(within(header).getByTestId("base-branch-chip").textContent).toContain("from origin/develop"));
    expect(within(header).getByTestId("base-branch-chip").getAttribute("aria-label")).toBe("Base branch: origin/develop");

    await openPlus();
    expect(screen.getByRole("switch", { name: "Start on a new branch in a worktree" }).getAttribute("aria-checked")).toBe("true");

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Fix login" } });
    const start = screen.getByRole("button", { name: "Create" });
    await waitFor(() => expect(start.hasAttribute("disabled")).toBe(false));
    fireEvent.click(start);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("create_session", expect.objectContaining({
      req: expect.objectContaining({ projectPath: project.path, useWorktree: true, baseRef: null }),
    })));
  });
});

describe("full-screen Home / New Session layout", () => {
  it("renders the emblem, the heading, one composer, suggestions that fit the project, and the + popover triggers", async () => {
    const { container } = render(<NewSessionView onCreated={vi.fn()} useWorktree={false} onUseWorktreeChange={vi.fn()} />);

    expect(screen.queryByTestId("home-radial-glow")).toBeNull();
    expect(screen.queryByTestId("home-starfield")).toBeNull();
    expect(screen.getByTestId("home-emblem")).toBeTruthy();
    expect(screen.getByRole("heading", { level: 1, name: "What should we build today?" })).toBeTruthy();
    const starters = screen.getByTestId("home-starter-prompts");
    // A clean Git project nobody has worked in here yet: get to know it, rather than review changes it does not have.
    expect(within(starters).getAllByRole("button").map((button) => button.textContent)).toEqual(["Explain this codebase", "Find a bug and fix it", "Plan an idea"]);

    fireEvent.click(within(starters).getByRole("button", { name: "Plan an idea" }));
    const promptInput = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(promptInput.value).toContain("Help me plan <your idea>.");
    await waitFor(() => {
      expect(promptInput.value.slice(promptInput.selectionStart, promptInput.selectionEnd)).toBe("<your idea>");
    });
    // It edits what is written, so it comes with the first words.
    expect(screen.getByTestId("ai-editor")).toBeTruthy();

    fireEvent.change(promptInput, { target: { value: "" } });
    const card = container.querySelector("[data-composer-box]");
    // One frame, the same as an open chat's composer.
    expect(card?.className).toContain("rounded-composer");
    expect(card?.querySelector("[class*='border-hairline'][class*='rounded-']")).toBeNull();
    expect(screen.queryByTestId("new-session-footer")).toBeNull();

    expect(screen.getByTestId("project-chip")).toBeTruthy();
    expect(screen.getByTestId("agent-menu")).toBeTruthy();
    expect(screen.getByTestId("new-session-add-context")).toBeTruthy();
    expect(screen.getByTestId("new-session-create")).toBeTruthy();
    expect(screen.queryByTestId("ai-editor")).toBeNull();
    // Secondary triggers stay tucked inside the + popover by default.
    expect(screen.queryByTestId("new-session-slash-trigger")).toBeNull();
    expect(screen.queryByTestId("new-session-mention-trigger")).toBeNull();

    await openPlus();
    fireEvent.click(screen.getByTestId("new-session-slash-trigger"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("/");

    await openPlus();
    fireEvent.click(screen.getByTestId("new-session-mention-trigger"));
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("/ @");
  });

  it("draws the page above the composer once, with the greeting, and not again for each letter typed", () => {
    const desk = vi.fn((greeting: React.ReactNode) => <div data-testid="desk">{greeting}</div>);
    render(<NewSessionView desk={desk} />);
    expect(screen.getByTestId("desk").contains(screen.getByTestId("new-session-heading"))).toBe(true);
    const drawn = desk.mock.calls.length;
    const field = screen.getByRole("textbox");
    for (const text of ["f", "fi", "fix"]) fireEvent.change(field, { target: { value: text } });
    expect((field as HTMLTextAreaElement).value).toBe("fix");
    expect(desk).toHaveBeenCalledTimes(drawn);
  });

  it("is one line in a low window only while the desk has something to show, and nobody writes", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(max-height: 640px)", media: query, addEventListener() {}, removeEventListener() {} }));
    let box: import("@/components/desk/FrontDesk").DeskBox | undefined;
    const { container } = render(<NewSessionView desk={(_, given) => { box = given; return null; }} />);
    const oneLine = () => container.querySelector("[data-composer-box]")!.hasAttribute("data-one-line");
    expect(box!.field.current).toBe(screen.getByRole("textbox"));
    expect(oneLine()).toBe(false);
    act(() => box!.onBusy(true));
    expect(oneLine()).toBe(true);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "fix" } });
    expect(oneLine()).toBe(false);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
    act(() => box!.onBusy(false));
    expect(oneLine()).toBe(false);
    vi.unstubAllGlobals();
  });

  it("omits the full-screen radial glow and heading when rendered inside the opt-in modal dialog", () => {
    render(<NewSessionView modal onCreated={vi.fn()} useWorktree={false} onUseWorktreeChange={vi.fn()} />);
    expect(screen.queryByTestId("home-radial-glow")).toBeNull();
    expect(screen.queryByTestId("new-session-heading")).toBeNull();
  });

  it("opens for a new team with Team mode on over what the box holds, asks what it should do, and starts nothing without a task", async () => {
    store.newSessionPrompt = { text: "/swarm ", nonce: 7, team: true };
    renderView();
    const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Prompt" });
    await waitFor(() => expect(box.value).toBe("/swarm "));
    expect(document.activeElement).toBe(box);
    expect(screen.getByTestId("new-team-question").textContent).toContain("What should the team do?");
    expect(screen.getByTestId("new-team-hint").textContent).toBe("A main agent splits the task and starts the others.");
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(screen.getByTestId("swarm-problem")).toBeTruthy());
    expect(createChat).not.toHaveBeenCalled();
    fireEvent.change(box, { target: { value: "/swarm Tidy the price list" } });
    expect(screen.queryByTestId("new-team-question")).toBeNull();
    expect(screen.queryByTestId("new-team-hint")).toBeNull();
  });

  it("keeps the words already in the box when a team is asked for", async () => {
    const view = renderView();
    const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Prompt" });
    fireEvent.change(box, { target: { value: "Tidy the price list" } });
    store.newSessionPrompt = { text: "/swarm ", nonce: 8, team: true };
    view.rerender(<NewSessionView />);
    await waitFor(() => expect(box.value).toBe("/swarm Tidy the price list"));
  });

  it("pre-seeds and focuses the composer from a one-shot newSessionPrompt without overwriting later edits", async () => {
    const prompt = "Help me set up a daily automation that reviews open PRs";
    store.newSessionPrompt = { text: prompt, nonce: 1 };

    const { rerender } = render(<NewSessionView onCreated={vi.fn()} useWorktree={false} onUseWorktreeChange={vi.fn()} />);
    const field = screen.getByRole("textbox", { name: "Prompt" }) as HTMLTextAreaElement;

    await waitFor(() => expect(field.value).toBe(prompt));
    expect(takeNewSessionPrompt).toHaveBeenCalledWith(1);
    expect(store.newSessionPrompt).toBeNull();
    expect(document.activeElement).toBe(field);
    await waitFor(() => {
      expect(field.selectionStart).toBe(prompt.length);
      expect(field.selectionEnd).toBe(prompt.length);
    });

    // Subsequent edits survive re-renders once the one-shot seed is consumed.
    fireEvent.change(field, { target: { value: "User edited prompt" } });
    rerender(<NewSessionView onCreated={vi.fn()} useWorktree={false} onUseWorktreeChange={vi.fn()} />);
    expect(field.value).toBe("User edited prompt");

    // A new prompt handoff with a fresh nonce re-seeds and re-focuses the composer.
    const nextPrompt = "Set up a remote cloud automation";
    store.newSessionPrompt = { text: nextPrompt, nonce: 2 };
    field.blur();
    rerender(<NewSessionView onCreated={vi.fn()} useWorktree={false} onUseWorktreeChange={vi.fn()} />);
    await waitFor(() => expect(field.value).toBe(nextPrompt));
    expect(takeNewSessionPrompt).toHaveBeenCalledWith(2);
    expect(document.activeElement).toBe(field);
  });
});

describe("where it runs", () => {
  it("is the first chip in the header once a project is chosen, even with no machine paired", async () => {
    render(<NewSessionView />);
    const header = screen.getByTestId("new-session-header");
    const where = await within(header).findByTestId("where-it-runs");
    expect(header.firstElementChild?.contains(where) || header.firstElementChild === where).toBe(true);
    expect(where.getAttribute("aria-label")).toMatch(/^Where it runs: This /);
  });
});
