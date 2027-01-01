import "@testing-library/dom";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
import { WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { FakeAgentRuntime } from "@/test/fakeAgentRuntime";
import type { TabEntry } from "@/types/session";
import { accessibilityPress, mouseClick } from "@/test/press";
import { useComposerSend } from "@/lib/composerSends";
import { openPermissionModes, permissionEntry } from "@/test/permissionMenu";

const { dragDropListener, invoke, openDialog } = vi.hoisted(() => ({ dragDropListener: vi.fn(), invoke: vi.fn(), openDialog: vi.fn() }));

vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: dragDropListener }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: React.ReactNode }) => children }));
/** The composer's dictation, as a test sets it: on or off, and whether the mic is already closing. */
const mic = vi.hoisted(() => ({ dictating: false, phase: "idle" as string, stop: vi.fn() }));
vi.mock("@/components/chat/Dictation", () => ({
  DictationStatus: () => null,
  // Only what the composer hands it: whether dictating into this composer is off.
  MicButton: ({ disabled }: { disabled?: boolean }) =>
    disabled === undefined ? null : <button data-testid="composer-mic-button" aria-label="Dictate" disabled={disabled} />,
  useDictationInto: () => ({ dictating: mic.dictating, state: { phase: mic.phase }, toggle: vi.fn(), stop: mic.stop, prepareSend: vi.fn(() => vi.fn()) }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("@/lib/hotkeys", () => ({ keycaps: () => [], useHotkey: vi.fn(), useShortcut: vi.fn(), useShortcutKeys: () => [], useShortcutKeycaps: () => () => [] }));
const listed = vi.hoisted(() => ({ models: [] as import("@/lib/api").ModelInfo[], loaded: false }));
vi.mock("@/lib/models", async (original) => ({
  // The pure helpers stay real; only the list and its loading are stubbed.
  ...(await original<typeof import("@/lib/models")>()),
  EFFORT_LABEL: {},
  PERMISSION_MODES: [
    { id: "auto", label: "Auto", hint: "" },
    { id: "bypassPermissions", label: "Full access", hint: "" },
  ],
  refreshModels: vi.fn(),
  upgradeHint: () => null,
  useModels: () => listed.models,
  useModelsLoaded: () => listed.loaded,
}));
vi.mock("@/lib/dialogs", () => ({ chooseMode: vi.fn() }));
// PRO-154: organization snippets for one test; the others get the real hooks.
const orgSnippets = vi.hoisted(() => ({ list: null as null | { id: string; name: string; keyword: string; body: string; createdBy: string; updatedBy: string; updatedAt: string }[] }));
vi.mock("@/lib/sharedSetups", async (original) => {
  const real = await original<typeof import("@/lib/sharedSetups")>();
  return {
    ...real,
    // The real hooks always run, so the hook order stays the same.
    useOrganizationSnippets: () => { const live = real.useOrganizationSnippets(); return orgSnippets.list ?? live; },
    useSharedSetupsOrg: () => { const live = real.useSharedSetupsOrg(); return orgSnippets.list ? { id: "org-a", name: "Fixture Labs", role: "member" as const } : live; },
  };
});

const { Composer } = await import("./Composer");
const { setPrefs } = await import("@/lib/prefs");
const { sendShortcut } = await import("@/lib/shortcuts");
const { resetComposerHistory, sentMessages } = await import("./useComposerHistory");
const { buildTranscript } = await import("@/lib/transcript");
const { RECOVERY_PROMPT } = await import("@/lib/recovery");
const { resetAttachmentNotices, useAttachmentNotices } = await import("@/lib/attachmentNotices");

const tab: TabEntry = {
  id: "tab-1",
  harness: "codex",
  model: "default",
  permissionMode: "auto",
  status: "idle",
  created: "2026-09-04T00:00:00Z",
  modified: "2026-09-04T00:00:00Z",
};

function TestComposer({ onSend, cwd, setupRunning = false }: { cwd?: string; onSend: (text: string, images: { mediaType: string; data: string; name?: string }[]) => Promise<void> | void; setupRunning?: boolean }) {
  const [draft, setDraft] = useState("");
  return <Composer cwd={cwd} tab={tab} busy={false} setupRunning={setupRunning} draft={draft} onDraftChange={setDraft} onSend={onSend} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
}

const MEDIA: Record<string, string> = { png: "image/png", webp: "image/webp", txt: "text/plain", md: "text/markdown", json: "application/json", log: "text/plain" };
/** What the runtime finds at a path: a name without an extension is a folder, which is never attached. */
function factsOf(path: string) {
  const name = path.split("/").pop()!;
  const ext = name.includes(".") ? name.split(".").pop()! : null;
  return ext ? { path, name, size: 3, mediaType: MEDIA[ext] ?? "application/octet-stream" } : { path, name, size: 0, unreadable: true };
}
/** The runtime answering for picked and dropped paths: `inspect_attachments` first, then `read_image_file` for an image. */
function nativeFiles(read: (path: string) => unknown = (path) => ({ name: path.split("/").pop(), mediaType: "image/png", data: "AQID" })) {
  invoke.mockImplementation(async (command: string, args: { paths?: string[]; path?: string } = {}) => {
    if (command === "inspect_attachments") return args.paths!.map(factsOf);
    if (command === "read_image_file") return read(args.path!);
    return [];
  });
}

beforeEach(() => {
  resetComposerHistory();
  resetAttachmentNotices();
  dragDropListener.mockResolvedValue(vi.fn());
  invoke.mockReset();
  openDialog.mockReset();
  vi.stubGlobal("crypto", { randomUUID: vi.fn(() => "attachment-1") });
  vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn(() => "blob:preview"), revokeObjectURL: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Open the unified `+` popover menu if it isn't already open. */
async function openPlusMenu(): Promise<HTMLElement> {
  if (!screen.queryByTestId("composer-plus-popover")) {
    fireEvent.click(screen.getByTestId("composer-options-menu"));
  }
  return screen.findByTestId("composer-plus-popover");
}

/** Open the `+` popover and trigger Attach files. */
async function clickAttach() {
  await openPlusMenu();
  fireEvent.click(screen.getByTestId("composer-overflow-attach"));
}

/** Return the Agent, Model, or Effort pane inside the open 3-pane model picker. */
async function openRow(name: RegExp): Promise<HTMLElement> {
  const top = (await screen.findAllByRole("menu", { hidden: true }))[0]!;
  const section = name.test("Agent") ? "agent" : name.test("Model") ? "model" : name.test("Effort") ? "effort" : null;
  if (section) {
    return within(top).getByTestId(`model-picker-${section}`);
  }
  fireEvent.keyDown(within(top).getByRole("menuitem", { name, hidden: true }), { key: "ArrowRight" });
  return waitFor(() => {
    const menus = screen.getAllByRole("menu", { hidden: true });
    if (menus.length < 2) throw new Error(`the ${name} submenu is not open`);
    return menus.at(-1)!;
  });
}

/** Close an open submenu (no-op for inline panes in the 3-pane picker). */
async function closeRow(sub: HTMLElement) {
  if (sub.getAttribute("data-picker-section")) return;
  fireEvent.keyDown(sub, { key: "ArrowLeft" });
  await waitFor(() => expect(screen.getAllByRole("menu", { hidden: true })).toHaveLength(1));
}

/** The open picker's choices, the Model pane's and then the Effort pane's, as `[text, ticked, disabled]`. */
async function pickerChoices(): Promise<{ text: string; ticked: boolean; disabled: boolean }[]> {
  const rows: { text: string; ticked: boolean; disabled: boolean }[] = [];
  const top = (await screen.findAllByRole("menu", { hidden: true }))[0]!;
  for (const section of ["model", "effort"] as const) {
    const pane = within(top).queryByTestId(`model-picker-${section}`);
    if (!pane) continue;
    rows.push(...within(pane).queryAllByRole("menuitemradio", { hidden: true }).map((item) => ({ text: item.textContent ?? "", ticked: item.getAttribute("aria-checked") === "true", disabled: item.getAttribute("aria-disabled") === "true" })));
  }
  return rows;
}
const choiceTexts = async () => (await pickerChoices()).map((row) => row.text);

it("shows setup progress while still letting the agent take a prompt", async () => {
  const onSend = vi.fn();
  render(<TestComposer onSend={onSend} setupRunning />);
  expect(screen.getByText("Setup running")).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Inspect the project" } });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
  expect(onSend).toHaveBeenCalledWith("Inspect the project", []);
});

describe("composer height", () => {
  // jsdom performs no layout, so scrollHeight is what the test says it is —
  // 0 stands in for a textarea inside a display: none tab panel.
  let scrollHeight = 0;
  const observers: ResizeObserverCallback[] = [];
  class CapturingResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      observers.push(callback);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const layOut = () => observers.forEach((notify) => notify([], {} as ResizeObserver));

  beforeEach(() => {
    scrollHeight = 0;
    observers.length = 0;
    vi.stubGlobal("ResizeObserver", CapturingResizeObserver);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => scrollHeight);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps the intrinsic height when measured while hidden", () => {
    const { container } = render(<TestComposer onSend={vi.fn()} />);
    const textarea = container.querySelector("textarea")!;

    expect(textarea.style.height).toBe("");
    expect(textarea.rows).toBe(1);
  });

  it("fits the content once the textarea is laid out", async () => {
    const { container } = render(<TestComposer onSend={vi.fn()} />);
    const textarea = container.querySelector("textarea")!;

    scrollHeight = 52;
    layOut();

    await waitFor(() => expect(textarea.style.height).toBe("52px"));
  });

  it("does not shrink a fitted textarea back to nothing when hidden again", async () => {
    const { container } = render(<TestComposer onSend={vi.fn()} />);
    const textarea = container.querySelector("textarea")!;
    scrollHeight = 52;
    layOut();
    await waitFor(() => expect(textarea.style.height).toBe("52px"));

    scrollHeight = 0;
    fireEvent.change(textarea, { target: { value: "still hidden" } });

    expect(textarea.style.height).toBe("52px");
  });

  it("measures again once the web fonts settle", async () => {
    let fontsSettled!: () => void;
    Object.defineProperty(document, "fonts", { configurable: true, value: { ready: new Promise<void>((resolve) => (fontsSettled = resolve)) } });
    scrollHeight = 40;
    const { container } = render(<TestComposer onSend={vi.fn()} />);
    const textarea = container.querySelector("textarea")!;
    expect(textarea.style.height).toBe("40px");

    scrollHeight = 46;
    fontsSettled();

    await waitFor(() => expect(textarea.style.height).toBe("46px"));
  });

  it("caps the height at ten lines", () => {
    const { container } = render(<TestComposer onSend={vi.fn()} />);
    const textarea = container.querySelector("textarea")!;

    scrollHeight = 900;
    fireEvent.change(textarea, { target: { value: "a".repeat(2_000) } });

    expect(textarea.style.height).toBe("240px");
  });
});

describe("sending while dictating", () => {
  afterEach(() => {
    mic.dictating = false;
    mic.phase = "idle";
    mic.stop.mockClear();
  });

  it("closes the mic and sends once the recogniser's last words are in the draft", async () => {
    const onSend = vi.fn();
    render(<TestComposer onSend={onSend} />);
    mic.dictating = true;
    mic.phase = "listening";
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Fix the" } });

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
    expect(mic.stop).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();

    // The mic closes, writing the settled words into the draft as it does.
    mic.dictating = false;
    mic.phase = "idle";
    await act(async () => fireEvent.change(screen.getByRole("textbox"), { target: { value: "Fix the build." } }));

    await waitFor(() => expect(onSend).toHaveBeenCalledWith("Fix the build.", []));
    expect(onSend).toHaveBeenCalledTimes(1);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  });

  it("does not stop a mic that is already closing, and still sends after it", async () => {
    const onSend = vi.fn();
    render(<TestComposer onSend={onSend} />);
    mic.dictating = true;
    mic.phase = "finishing";
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Run the tests" } });

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
    expect(mic.stop).not.toHaveBeenCalled();
    expect(onSend).not.toHaveBeenCalled();

    mic.dictating = false;
    mic.phase = "idle";
    await act(async () => fireEvent.change(screen.getByRole("textbox"), { target: { value: "Run the tests." } }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("Run the tests.", []));
  });

  it("sends at once when not dictating", async () => {
    const onSend = vi.fn();
    render(<TestComposer onSend={onSend} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Hello" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
    expect(mic.stop).not.toHaveBeenCalled();
    expect(onSend).toHaveBeenCalledWith("Hello", []);
  });
});

describe("composer attachments", () => {
  it("selects files from the attach icon", async () => {
    openDialog.mockResolvedValue(["/tmp/proof.png"]);
    nativeFiles();
    const onSend = vi.fn();
    render(<TestComposer onSend={onSend} />);

    await clickAttach();

    expect(await screen.findByTitle("proof.png")).toBeTruthy();
    expect(openDialog).toHaveBeenCalledWith({ multiple: true, title: "Attach files" });
    expect(invoke).toHaveBeenCalledWith("inspect_attachments", { paths: ["/tmp/proof.png"] });
    expect(invoke).toHaveBeenCalledWith("read_image_file", { path: "/tmp/proof.png" });
  });

  it("clears the browser-picker attachment after send", async () => {
    const onSend = vi.fn();
    const { container } = render(<TestComposer onSend={onSend} />);
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const image = new File([new Uint8Array([1, 2, 3])], "raccoon.png", { type: "image/png" });

    fireEvent.change(input, { target: { files: [image] } });

    expect(await screen.findByTitle("raccoon.png")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledWith("", [expect.objectContaining({ name: "raccoon.png", mediaType: "image/png" })]));
    expect(screen.queryByTitle("raccoon.png")).toBeNull();
    expect(input.value).toBe("");
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview");
  });

  it("accepts an image dropped onto the composer", async () => {
    const onSend = vi.fn();
    const { container } = render(<TestComposer onSend={onSend} />);
    const image = new File([new Uint8Array([4, 5, 6])], "drop.webp", { type: "image/webp" });
    const dropTarget = container.querySelector("textarea")!.parentElement!;

    fireEvent.drop(dropTarget, { dataTransfer: { files: [image], types: ["Files"] } });

    expect(await screen.findByTitle("drop.webp")).toBeTruthy();
  });

  it("a file dropped from this computer attaches for a local agent, a folder is mentioned, and a cloud agent takes images only", async () => {
    nativeFiles((path) => (path.endsWith(".png") ? { mediaType: "image/png", data: "YWJj", name: "shot.png" } : null));
    let drop: (event: { payload: { type: string; paths: string[] } }) => Promise<void> = async () => undefined;
    let listening = 0;
    dragDropListener.mockImplementation(async (listener: typeof drop) => {
      drop = listener;
      listening += 1;
      return vi.fn();
    });
    function Dropped({ remote }: { remote: boolean }) {
      const [draft, setDraft] = useState("");
      return <Composer tab={tab} remote={remote} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
    }
    const view = render(<Dropped remote={false} />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(listening).toBeGreaterThan(0));
    await act(async () => drop({ payload: { type: "over", paths: [] } }));
    expect(screen.getByText("Drop files to attach")).toBeTruthy();
    await act(async () => drop({ payload: { type: "drop", paths: ["/Users/me/notes.txt", "/Users/me/project"] } }));
    expect(await screen.findByTitle("notes.txt")).toBeTruthy();
    // The folder is not a file to attach: the agent is pointed at it by its path, as before.
    expect(box.value).toBe("@/Users/me/project ");
    expect(screen.queryByTitle("project")).toBeNull();
    expect(screen.queryByTestId("attach-notice")).toBeNull();
    view.unmount();
    listening = 0;

    render(<Dropped remote />);
    const cloudBox = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(listening).toBeGreaterThan(0));
    await act(async () => drop({ payload: { type: "over", paths: [] } }));
    expect(screen.getByText("Drop images to attach")).toBeTruthy();
    await act(async () => drop({ payload: { type: "drop", paths: ["/Users/me/notes.txt"] } }));
    expect(cloudBox.value).toBe("");
    expect(screen.queryByTitle("notes.txt")).toBeNull();
    // It says why, instead of ignoring the file without a word (an over-5 MB image reads the same way).
    expect(screen.getByTestId("attach-notice").textContent).toBe("notes.txt was not attached: only images (PNG, JPEG, GIF, WebP) up to 5 MB can be sent to a cloud agent.");
    // The next image attached clears it.
    await act(async () => drop({ payload: { type: "drop", paths: ["/Users/me/shot.png"] } }));
    expect(screen.queryByTestId("attach-notice")).toBeNull();
    expect(await screen.findByTitle("shot.png")).toBeTruthy();
    // A cloud tab is never asked to store anything.
    expect(invoke.mock.calls.filter(([command]) => command === "inspect_attachments")).toHaveLength(1);
  });

  it("does not dump an unreadable dropped image file into an empty composer as @path, and quotes dropped folders with spaces", async () => {
    invoke.mockImplementation(async (command: string, args: { paths?: string[] } = {}) => {
      if (command === "inspect_attachments") {
        return args.paths!.map((path) => {
          const name = path.split("/").pop()!;
          if (name.endsWith(".png")) return { path, name, size: 0, unreadable: true, isDir: false };
          return { path, name, size: 0, unreadable: true, isDir: true };
        });
      }
      return [];
    });
    let drop: (event: { payload: { type: string; paths: string[] } }) => Promise<void> = async () => undefined;
    let listening = 0;
    dragDropListener.mockImplementation(async (listener: typeof drop) => {
      drop = listener;
      listening += 1;
      return vi.fn();
    });
    function EmptyComposer() {
      const [draft, setDraft] = useState("");
      return <Composer tab={tab} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
    }
    render(<EmptyComposer />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(listening).toBeGreaterThan(0));

    // Dropping an unreadable macOS temp screenshot must NEVER insert `@NSIRD_...` into the empty composer.
    await act(async () => drop({
      payload: {
        type: "drop",
        paths: ["/var/folders/nb/T/TemporaryItems/NSIRD_screencaptureui_ZlPDCk/Screenshot 2026-12-07 at 2.46.11 PM.png"],
      },
    }));
    expect(box.value).toBe("");

    // Dropping a real folder whose path contains spaces must be cleanly quoted as one `@"..."` mention.
    await act(async () => drop({
      payload: {
        type: "drop",
        paths: ["/Users/me/My Screenshots"],
      },
    }));
    expect(box.value).toBe('@"/Users/me/My Screenshots" ');
  });

  it("PRO-407: a machine tab takes any file, sends it with the message, and leaves a dropped folder out with a word", async () => {
    nativeFiles((path) => (path.endsWith(".png") ? { mediaType: "image/png", data: "YWJj", name: "shot.png" } : null));
    let drop: (event: { payload: { type: string; paths: string[] } }) => Promise<void> = async () => undefined;
    let listening = 0;
    dragDropListener.mockImplementation(async (listener: typeof drop) => {
      drop = listener;
      listening += 1;
      return vi.fn();
    });
    const onSend = vi.fn();
    function Machine() {
      const [draft, setDraft] = useState("");
      return <Composer tab={tab} remote attachFiles busy={false} draft={draft} onDraftChange={setDraft} onSend={onSend} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
    }
    const { container } = render(<Machine />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    await waitFor(() => expect(listening).toBeGreaterThan(0));
    await act(async () => drop({ payload: { type: "over", paths: [] } }));
    expect(screen.getByText("Drop files to attach")).toBeTruthy();
    await act(async () => drop({ payload: { type: "drop", paths: ["/Users/me/notes.txt", "/Users/me/project"] } }));
    expect(await screen.findByTitle("notes.txt")).toBeTruthy();
    // A folder's path here names nothing on the machine: never mentioned, and said.
    expect(box.value).toBe("");
    expect(screen.getByTestId("attach-notice").textContent).toBe("project was not attached: only files can be sent to an agent on another computer, not folders.");
    // The picker offers every file, not only images.
    expect(container.querySelector<HTMLInputElement>('input[type="file"]')!.accept).toBe("");
    fireEvent.change(box, { target: { value: "Read this" } });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
    expect(onSend).toHaveBeenCalledWith("Read this", [], false, [expect.objectContaining({ name: "notes.txt", path: "/Users/me/notes.txt" })]);
  });

  it("hands over the very same image when a failed send is tried again", async () => {
    const sent: unknown[] = [];
    const onSend = vi.fn(async (_text: string, images: unknown[]) => {
      sent.push(images[0]);
      if (sent.length === 1) throw new Error("offline");
    });
    const { container } = render(<TestComposer onSend={onSend} />);
    const image = new File([new Uint8Array([1, 2, 3])], "retry.png", { type: "image/png" });
    fireEvent.drop(container.querySelector("textarea")!.parentElement!, { dataTransfer: { files: [image], types: ["Files"] } });
    await screen.findByTitle("retry.png");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    expect(sent[1]).toBe(sent[0]);
  });

  it("keeps an attachment when sending fails", async () => {
    const onSend = vi.fn().mockRejectedValue(new Error("offline"));
    const { container } = render(<TestComposer onSend={onSend} />);
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const image = new File([new Uint8Array([7, 8, 9])], "retry.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [image] } });
    expect(await screen.findByTitle("retry.png")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(screen.getByTitle("retry.png")).toBeTruthy();
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith("blob:preview");
  });
});

describe("composer pickers", () => {
  // hidden: an open modal menu hides the rest of the page from the accessibility tree.
  const picker = (name: RegExp) => screen.getByRole("button", { name, hidden: true });

  it("does not render a handoff item under Agent, and has no standing warning about the cache", async () => {
    const run = vi.fn();
    const onSetModel = vi.fn();
    const props = { tab, busy: false, draft: "", onDraftChange: vi.fn(), onSend: vi.fn(), onStop: vi.fn(), onSetModel, onSetEffort: vi.fn(), onSetMode: vi.fn() };
    render(<Composer {...props} hasConversation agentHandoff={{ id: "claude", name: "Claude Code", run }} />);
    mouseClick(screen.getByTestId("model-picker"));
    const top = await screen.findByRole("menu");
    // Agent rail, Model pane, and Effort pane are rendered inline in the 3-pane picker.
    expect(within(top).getByTestId("model-picker-agent").textContent).toContain("Codex");
    expect(top.textContent).not.toContain("prompt cache");
    expect(screen.queryByRole("note")).toBeNull();
    const agents = await openRow(/^Agent/);
    expect(within(agents).getByTestId("model-picker-agent-codex")).toBeTruthy();
    expect(within(agents).queryByTestId("composer-agent-handoff")).toBeNull();
    expect(within(agents).queryByRole("menuitem", { name: /Hand off/, hidden: true })).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(onSetModel).not.toHaveBeenCalled();
  });

  it("the model picker opens on a real mouse click and closes on a second one", async () => {
    const models = await import("@/lib/models");
    render(<TestComposer onSend={vi.fn()} />);
    for (const [name, label] of [[/Default/, "Loading Codex model"]] as const) {
      mouseClick(picker(name));
      const menu = await screen.findByRole("menu");
      expect(menu.textContent).toContain(label);
      expect(picker(name).getAttribute("aria-expanded")).toBe("true");
      mouseClick(picker(name));
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    }
    // Opening the model picker re-reads the models.
    expect(models.refreshModels).toHaveBeenCalled();
  });

  it("open on an accessibility press (a click with no pointerdown)", async () => {
    render(<TestComposer onSend={vi.fn()} />);
    accessibilityPress(picker(/Default/));
    await screen.findByRole("menu");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    await openPlusMenu();
    accessibilityPress(picker(/^Permission mode/));
    await screen.findByRole("menu");
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });
});

describe("a Claude alias in the model picker (#256)", () => {
  const claude = (id: string, label: string, extra: Partial<import("@/lib/api").ModelInfo> = {}) => ({ id, label, harness: "claude", efforts: [], defaultEffort: null, acceptsImages: true, isDefault: false, upgrade: null, description: null, ...extra });
  const onOpus: TabEntry = { ...tab, harness: "claude", model: "opus" };
  const show = (props: Partial<Parameters<typeof Composer>[0]> = {}) =>
    render(<Composer tab={onOpus} busy={false} draft="" onDraftChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} {...props} />);

  beforeEach(() => {
    listed.models = [claude("opus", "Opus", { alias: true, resolved: "claude-opus-5-5", isDefault: true, efforts: ["low", "high"], defaultEffort: "high" }), claude("claude-opus-5-5", "Opus 5.5"), claude("claude-opus-5", "Opus 5")];
  });
  afterEach(() => {
    listed.models = [];
  });

  it("names the version the CLI says the alias runs, and says in its title that the alias follows the latest", () => {
    show();
    const button = screen.getByTitle("Model: Opus (latest, running Opus 5.5)");
    expect(button.textContent).toBe("Opus 5.5");
  });

  it("reads differently on the alias and on the same version pinned", () => {
    show({ tab: { ...onOpus, model: "claude-opus-5-5" } });
    expect(screen.getByTitle("Model: Opus 5.5").textContent).toBe("Opus 5.5");
  });

  it("names what the session itself reported over what the CLI listed", () => {
    show({ reportedModel: "claude-opus-5" });
    expect(screen.getByTitle("Model: Opus (latest, running Opus 5)").textContent).toBe("Opus 5");
  });

  it("claims no version for a cloud tab until its session reports one", () => {
    const view = show({ modelsAreLocal: false });
    expect(screen.getByTitle("Model: Opus (latest)").textContent).toBe("Opus");
    view.unmount();
    show({ modelsAreLocal: false, reportedModel: "claude-opus-5-5" });
    expect(screen.getByTitle("Model: Opus (latest, running Opus 5.5)").textContent).toBe("Opus 5.5");
  });

  it("offers a cloud tab the aliases only, and keeps a pinned version it is already on", async () => {
    const view = show({ modelsAreLocal: false });
    mouseClick(screen.getByTitle("Model: Opus (latest)"));
    await screen.findByRole("menu");
    // The desktop's pinned versions may not exist on the workspace's CLI.
    const sub = await openRow(/^Model/);
    expect(within(sub).queryByTestId("model-picker-versions")).toBeNull();
    await closeRow(sub);
    expect(await choiceTexts()).toEqual(["Opuslatest", "low", "high"]);
    view.unmount();
    show({ modelsAreLocal: false, tab: { ...onOpus, model: "claude-opus-5" } });
    mouseClick(screen.getByTitle("Model: Opus 5"));
    const choices = await pickerChoices();
    expect(choices.map((row) => row.text)).toEqual(["Opuslatest", "Opus 5", "low", "high"]);
    expect(choices.find((row) => row.text === "Opus 5")?.disabled).toBe(true);
  });

  it("offers the alias and, apart, the versions that can be pinned", async () => {
    const onSetModel = vi.fn();
    show({ onSetModel });
    mouseClick(screen.getByTitle("Model: Opus (latest, running Opus 5.5)"));
    // The versions wait behind one row, so the list opens short.
    expect(await choiceTexts()).toEqual(["Opuslatest · Opus 5.5", "low", "high"]);
    const menu = await openRow(/^Model/);
    fireEvent.click(within(menu).getByTestId("model-picker-versions"));
    expect(await choiceTexts()).toEqual(["Opuslatest · Opus 5.5", "Opus 5.5", "Opus 5", "low", "high"]);
    // Before the first turn a pick applies at once.
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Opus 5", hidden: true }));
    expect(onSetModel).toHaveBeenCalledWith("claude-opus-5");
    expect(screen.queryByTestId("model-switch-confirm")).toBeNull();
  });

  it("offers the VM's pinned versions and resolved alias, then aliases only when disconnected", async () => {
    const runtime = new FakeAgentRuntime();
    runtime.agents[0].models = [claude("opus", "Opus", { alias: true, isDefault: true, resolved: "claude-opus-4-6" }), claude("claude-opus-4-6", "Opus 4.6")];
    const client = new WorkspaceRpcClient(runtime);
    runtime.connect();
    const onSetModel = vi.fn();
    show({ modelsAreLocal: false, modelClient: client, onSetModel });
    const button = await screen.findByTitle("Model: Opus (latest, running Opus 4.6)");
    mouseClick(button);
    await screen.findByRole("menu");
    const menu = await openRow(/^Model/);
    expect(within(menu).getByText("latest · Opus 4.6")).toBeTruthy();
    expect(within(menu).queryByRole("menuitemradio", { name: "Opus 5.5", hidden: true })).toBeNull();
    mouseClick(within(menu).getByRole("menuitemradio", { name: "Opus 4.6", hidden: true }));
    expect(onSetModel).toHaveBeenCalledWith("claude-opus-4-6");
    await waitFor(() => expect(screen.queryByRole("menu", { hidden: true })).toBeNull());
    act(() => runtime.emit({ state: "suspended" }));
    mouseClick(screen.getByTitle("Model: Opus (latest)"));
    expect(await choiceTexts()).toEqual(["Opuslatest", "low", "high"]);
  });

  it("reads a stored pinned id the list no longer carries", async () => {
    show({ tab: { ...onOpus, model: "claude-opus-4-8" } });
    // Still what the tab runs: it is named, not passed off as the default,
    const button = screen.getByTitle("Model: Opus 4.8");
    expect(button.textContent).toBe("Opus 4.8");
    // and it keeps the effort menu of its family and its own ticked row.
    mouseClick(button);
    const choices = await pickerChoices();
    expect(choices.map((row) => row.text)).toEqual(["Opuslatest · Opus 5.5", "Opus 4.8", "low", "high"]);
    expect(choices.find((row) => row.text === "Opus 4.8")?.ticked).toBe(true);
  });
});

describe("the pickers show what the agent is running (#404)", () => {
  const entry = (harness: string, id: string, label: string, extra: Partial<import("@/lib/api").ModelInfo> = {}) => ({ id, label, harness, efforts: ["low", "high"], defaultEffort: "low", acceptsImages: true, isDefault: false, upgrade: null, description: null, ...extra });
  const onSol: TabEntry = { ...tab, harness: "codex", model: "gpt-5.6-sol", effort: "low" };
  const show = (shown: TabEntry, props: Partial<Parameters<typeof Composer>[0]> = {}) =>
    render(<Composer tab={shown} busy={false} draft="" onDraftChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} {...props} />);
  const ticked = (menu: HTMLElement) => within(menu).getAllByRole("menuitemradio").filter((item) => item.getAttribute("aria-checked") === "true").map((item) => item.textContent);
  const tickedChoices = async () => (await pickerChoices()).filter((row) => row.ticked).map((row) => row.text);
  const pending = () => screen.queryByTestId("composer-settings-pending")?.textContent ?? null;

  beforeEach(() => {
    listed.models = [entry("codex", "gpt-5.6-sol", "GPT-5.6 Sol", { isDefault: true }), entry("codex", "gpt-6-astra", "GPT-6 Astra")];
  });
  afterEach(() => {
    listed.models = [];
  });

  it("says nothing is on its way when the tab is on what was chosen", async () => {
    show(onSol);
    expect(pending()).toBeNull();
    mouseClick(screen.getByTitle("Model: GPT-5.6 Sol · low"));
    expect(await tickedChoices()).toEqual(["GPT-5.6 Sol", "low"]);
  });

  it("keeps showing the running model and effort while a change waits for the turn", async () => {
    show({ ...onSol, requestedModel: "gpt-6-astra", requestedEffort: "high" }, { busy: true });
    // Never the model the agent is not on yet.
    const button = screen.getByTitle("Model: GPT-5.6 Sol · low");
    expect(button.textContent).toBe("GPT-5.6 Sollow");
    expect(pending()).toBe("Switching to GPT-6 Astra · High after this turn");
    mouseClick(button);
    const choices = await pickerChoices();
    expect(choices.filter((row) => row.ticked).map((row) => row.text)).toEqual(["GPT-5.6 Sol", "low"]);
    expect(choices.map((row) => row.text)).toEqual(["GPT-5.6 Sol", "GPT-6 Astraswitching…", "low", "high"]);
    expect(screen.getByTitle("Switching…").textContent).toBe("high");
  });

  it("says a change to an idle agent is on its way, for either setting alone", () => {
    const view = show({ ...onSol, requestedModel: "gpt-6-astra" });
    expect(pending()).toBe("Switching to GPT-6 Astra…");
    view.unmount();
    show({ ...onSol, requestedEffort: "high" });
    expect(pending()).toBe("Switching to High effort…");
  });

  it("moves to the new values once the agent runs them, and back to nothing pending when it refuses", () => {
    const view = show({ ...onSol, requestedModel: "gpt-6-astra" }, { busy: true });
    view.rerender(<Composer tab={{ ...onSol, model: "gpt-6-astra" }} busy={false} draft="" onDraftChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />);
    expect(screen.getByTitle("Model: GPT-6 Astra · low")).toBeTruthy();
    expect(pending()).toBeNull();
    // Refused: the request is gone and the tab is where it was.
    view.rerender(<Composer tab={onSol} busy={false} draft="" onDraftChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />);
    expect(screen.getByTitle("Model: GPT-5.6 Sol · low")).toBeTruthy();
    expect(pending()).toBeNull();
  });

  it("shows a model and an effort the app has never heard of as the agent reported them", async () => {
    show({ ...onSol, model: "gpt-9-nova", effort: "ultra" });
    const button = screen.getByTitle("Model: GPT-9 Nova · ultra");
    expect(button.textContent).toBe("GPT-9 Novaultra");
    mouseClick(button);
    const choices = await pickerChoices();
    expect(choices.filter((row) => row.ticked).map((row) => row.text)).toEqual(["GPT-9 Nova", "ultra"]);
    // What can be chosen instead is still offered.
    expect(choices.map((row) => row.text)).toEqual(["GPT-5.6 Sol", "GPT-6 Astra", "GPT-9 Nova", "low", "high", "ultra"]);
  });

  it("names a requested model it has no entry for by its id", () => {
    show({ ...onSol, requestedModel: "gpt-9-nova", requestedEffort: "ultra" });
    expect(pending()).toBe("Switching to GPT-9 Nova · Ultra…");
  });

  it("keeps showing the mode the agent is in while another waits for the restart (#417)", async () => {
    show({ ...onSol, permissionMode: "plan", requestedPermissionMode: "auto" }, { busy: true });
    expect(pending()).toBe("Switching to Auto after this turn");
    // The options button is named after the mode in its tooltip; the menu's row wears plan's shield.
    expect(screen.queryByTestId("permission-mode-dot")).toBeNull();
    await openPlusMenu();
    const entry = await permissionEntry();
    expect(entry.getAttribute("title")).toBe("Permission mode: Plan");
    expect(within(entry).getByTestId("permission-mode-icon").getAttribute("class")).toContain("text-info");
    expect(screen.getByTestId("permission-mode-label").textContent).toBe("Plan");
    const menu = await openPermissionModes();
    expect(ticked(menu)).toEqual([]);
    expect(within(menu).getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual([
      "Autoswitching…",
      "Full access",
    ]);
  });

  it("names a waiting mode alongside a waiting model", () => {
    show({ ...onSol, requestedModel: "gpt-6-astra", requestedPermissionMode: "plan" }, { busy: true });
    expect(pending()).toBe("Switching to GPT-6 Astra and Plan mode after this turn");
  });

  it("shows a mode set in the terminal that the picker does not offer as reported (#417)", async () => {
    show({ ...onSol, permissionMode: "never, workspace-write" });
    await openPlusMenu();
    expect((await permissionEntry()).getAttribute("title")).toBe("Permission mode: never, workspace-write");
    expect(screen.getByTestId("permission-mode-label").textContent).toBe("never, workspace-write");
    const menu = await openPermissionModes();
    // It is the one ticked, and what the picker does offer is still there to choose.
    expect(ticked(menu)).toEqual(["never, workspace-writeSet in the terminal."]);
    expect(within(menu).getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual([
      "never, workspace-writeSet in the terminal.",
      "Auto",
      "Full access",
    ]);
  });

  it("ticks the picker's entry for a mode stored under an older spelling", async () => {
    listed.models = [];
    show({ ...tab, permissionMode: "auto" });
    await openPlusMenu();
    const menu = await openPermissionModes();
    expect(ticked(menu)).toEqual(["Auto"]);
    expect(screen.queryByTestId("permission-mode-reported")).toBeNull();
  });

  it("offers no effort for an agent that has none", async () => {
    listed.models = [entry("cursor", "auto", "Auto", { isDefault: true, efforts: [], defaultEffort: null }), entry("cursor", "gpt-5", "GPT-5", { efforts: [], defaultEffort: null })];
    // A stale effort on the tab is not shown either.
    show({ ...tab, harness: "cursor", model: "auto", effort: "high" });
    const button = screen.getByTitle("Model: Auto");
    expect(button.textContent).toBe("Auto");
    mouseClick(button);
    const menu = await screen.findByRole("menu");
    expect(menu.textContent).not.toContain("Effort");
    expect(await choiceTexts()).toEqual(["Auto", "GPT-5"]);
  });
});

describe("a shared cloud tab's limits (PRO-30 review)", () => {
  it("disables the model and mode pickers with the reason, and hides Stop when this reader may not stop", async () => {
    const onSetMode = vi.fn();
    render(
      <Composer
        tab={tab}
        busy
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={onSetMode}
        settingsLockedReason="Only a VM admin or someone who can approve permissions changes the model, effort or permission mode"
        canStop={false}
      />,
    );
    const model = screen.getByRole("button", { name: /^Model: Only a VM admin/ }) as HTMLButtonElement;
    expect(model.disabled).toBe(true);
    await openPlusMenu();
    const mode = await permissionEntry();
    expect(mode.getAttribute("aria-label")).toMatch(/^Permission mode: Only a VM admin/);
    expect(mode.hasAttribute("data-disabled")).toBe(true);
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });

  it("turns Attach files, Bypass and Dictate off with the composer for someone who may not send (a viewer)", async () => {
    const base = { tab, busy: false, draft: "", onDraftChange: vi.fn(), onSend: vi.fn(), onStop: vi.fn(), onSetModel: vi.fn(), onSetEffort: vi.fn(), onSetMode: vi.fn() };
    const { rerender } = render(<Composer {...base} disabled disabledReason="You can view this VM; ask an admin for driver access" />);
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("composer-mic-button") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("permission-mode") as HTMLButtonElement).disabled).toBe(true);
    await openPlusMenu();
    expect((screen.getByTestId("composer-overflow-attach") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("composer-plus-more"));
    expect((screen.getByTestId("composer-overflow-dictate") as HTMLButtonElement).disabled).toBe(true);
    // A click on the disabled attach item opens nothing.
    fireEvent.click(screen.getByTestId("composer-overflow-attach"));
    expect(openDialog).not.toHaveBeenCalled();
    rerender(<Composer {...base} />);
    expect((screen.getByTestId("composer-mic-button") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId("permission-mode") as HTMLButtonElement).disabled).toBe(false);
    await openPlusMenu();
    expect((screen.getByTestId("composer-overflow-attach") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId("composer-overflow-dictate") as HTMLButtonElement).disabled).toBe(false);
  });

  it("says when a chosen setting has not reached the agent yet", () => {
    const base = { tab, busy: false, draft: "", onDraftChange: vi.fn(), onSend: vi.fn(), onStop: vi.fn(), onSetModel: vi.fn(), onSetEffort: vi.fn(), onSetMode: vi.fn() };
    const { rerender } = render(<Composer {...base} settingsNote="Model, effort and mode changes apply with your next message" />);
    expect(screen.getByTestId("composer-settings-note").textContent).toBe("Model, effort and mode changes apply with your next message");
    // The pickers stay usable: this is not a lock.
    expect(screen.queryByRole("button", { name: /^Model: / })).toBeNull();
    rerender(<Composer {...base} />);
    expect(screen.queryByTestId("composer-settings-note")).toBeNull();
  });

  // #427: the control names what its press does now. Stop interrupts; only "Stop session" ends the agent's process.
  it("calls its stop control Stop while that interrupts, and Stop session once it would end the process", () => {
    const onStop = vi.fn();
    const base = { tab, busy: true, draft: "", onDraftChange: vi.fn(), onSend: vi.fn(), onStop, onSetModel: vi.fn(), onSetEffort: vi.fn(), onSetMode: vi.fn() };
    const view = render(<Composer {...base} stopMode="interrupt" />);
    expect(screen.queryByRole("button", { name: "Stop session" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(onStop).toHaveBeenCalledTimes(1);

    view.rerender(<Composer {...base} stopMode="force" />);
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Stop session" }));
    expect(onStop).toHaveBeenCalledTimes(2);
  });

  it("keeps the pickers and Stop by default", () => {
    render(<Composer tab={tab} busy draft="" onDraftChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Model: / })).toBeNull();
  });
});

describe("composer history (PRO-85)", () => {
  const SENT = ["first message", "second message", "third message"];
  // The draft lives outside the composer, as a tab's does, so it outlasts a remount.
  const drafts = new Map<string, string>();

  function HistoryComposer({ history = SENT, cwd, onSend = vi.fn(), id = "tab-history", followUps, held = null }: { history?: string[]; cwd?: string; onSend?: (text: string) => Promise<void> | void; id?: string; followUps?: "now" | "hold"; held?: string | null }) {
    const [draft, setDraft] = useState(drafts.get(id) ?? "");
    const change = (text: string) => {
      drafts.set(id, text);
      setDraft(text);
    };
    return <Composer tab={{ ...tab, id }} followUps={followUps} cwd={cwd} busy={!!followUps} draft={draft} onDraftChange={change} onSend={onSend} history={history} heldReason={held} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
  }

  const field = () => document.querySelector("textarea") as HTMLTextAreaElement;
  /** A real key press on the composer; true when the composer took it (the caret did not move instead). */
  const press = (key: "ArrowUp" | "ArrowDown" | "Enter", init: KeyboardEventInit = {}) => !fireEvent.keyDown(field(), { key, ...init });
  const type = (text: string, caret = text.length) => {
    fireEvent.change(field(), { target: { value: text } });
    field().setSelectionRange(caret, caret);
    fireEvent.select(field());
  };

  beforeEach(() => {
    drafts.clear();
    // jsdom has no layout; the picker scrolls its highlighted row into view.
    Element.prototype.scrollIntoView = vi.fn();
  });

  it("Up on an empty composer shows the last message, then older ones; Down comes back to the newest and then the draft", () => {
    render(<HistoryComposer />);

    expect(press("ArrowUp")).toBe(true);
    expect(field().value).toBe("third message");
    press("ArrowUp");
    expect(field().value).toBe("second message");
    press("ArrowUp");
    expect(field().value).toBe("first message");
    // Nothing older: the key is left to the caret.
    expect(press("ArrowUp")).toBe(false);
    expect(field().value).toBe("first message");

    press("ArrowDown");
    expect(field().value).toBe("second message");
    press("ArrowDown");
    expect(field().value).toBe("third message");
    press("ArrowDown");
    expect(field().value).toBe("");
    expect(press("ArrowDown")).toBe(false);
    expect(field().value).toBe("");
  });

  it("puts the caret at the end of a recalled message", () => {
    render(<HistoryComposer />);
    press("ArrowUp");
    expect([field().selectionStart, field().selectionEnd]).toEqual([13, 13]);
  });

  it("keeps the unsent draft and restores it past the newest message", () => {
    render(<HistoryComposer />);
    type("half written");

    press("ArrowUp");
    press("ArrowUp");
    expect(field().value).toBe("second message");
    press("ArrowDown");
    press("ArrowDown");

    expect(field().value).toBe("half written");
  });

  it("does nothing on Down when no history is being browsed, and nothing at all without history", () => {
    const { unmount } = render(<HistoryComposer />);
    type("a draft");
    expect(press("ArrowDown")).toBe(false);
    expect(field().value).toBe("a draft");
    unmount();

    render(<HistoryComposer history={[]} id="tab-empty" />);
    expect(press("ArrowUp")).toBe(false);
    expect(field().value).toBe("");
  });

  it("moves the caret inside a multi-line draft; history starts only from its first line and gives the draft back whole", () => {
    render(<HistoryComposer />);
    const text = "line one\nline two\nline three";

    // On the last line and on a middle line, Up is the caret's.
    type(text);
    expect(press("ArrowUp")).toBe(false);
    type(text, 12);
    expect(press("ArrowUp")).toBe(false);
    expect(press("ArrowDown")).toBe(false);
    expect(field().value).toBe(text);

    // On the first line it recalls, and Down brings every line back.
    type(text, 4);
    expect(press("ArrowDown")).toBe(false);
    expect(press("ArrowUp")).toBe(true);
    expect(field().value).toBe("third message");
    expect(press("ArrowDown")).toBe(true);
    expect(field().value).toBe(text);
  });

  it("walks on through a recalled multi-line message, but moves the caret once the reader has placed it", () => {
    render(<HistoryComposer history={["older", "two\nlines"]} />);
    press("ArrowUp");
    expect(field().value).toBe("two\nlines");
    press("ArrowUp");
    expect(field().value).toBe("older");
    press("ArrowDown");
    expect(field().value).toBe("two\nlines");

    // Caret moved to the first line: Down is the caret's, Up still recalls.
    field().setSelectionRange(1, 1);
    expect(press("ArrowDown")).toBe(false);
    expect(field().value).toBe("two\nlines");
    expect(press("ArrowUp")).toBe(true);
    expect(field().value).toBe("older");
  });

  it("leaves a selection, modified arrows and IME composition alone", () => {
    render(<HistoryComposer />);
    expect(press("ArrowUp", { shiftKey: true })).toBe(false);
    expect(press("ArrowUp", { altKey: true })).toBe(false);
    expect(press("ArrowUp", { metaKey: true })).toBe(false);
    expect(press("ArrowUp", { isComposing: true })).toBe(false);
    type("some words");
    field().setSelectionRange(0, 4);
    expect(press("ArrowUp")).toBe(false);
    expect(field().value).toBe("some words");
  });

  it("sends an edited recalled message without changing the history, and gives back the draft set aside for it", async () => {
    const history = [...SENT];
    const onSend = vi.fn();
    render(<HistoryComposer history={history} onSend={onSend} />);
    type("work in progress");
    press("ArrowUp");
    fireEvent.change(field(), { target: { value: "third message, edited" } });

    // The edit is kept while browsing…
    field().setSelectionRange(0, 0);
    press("ArrowUp");
    expect(field().value).toBe("second message");
    press("ArrowDown");
    expect(field().value).toBe("third message, edited");

    press("Enter");
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("third message, edited", []));
    // …and the history itself is untouched; the unsent draft is back.
    expect(history).toEqual(SENT);
    await waitFor(() => expect(field().value).toBe("work in progress"));
    press("ArrowUp");
    expect(field().value).toBe("third message");
  });

  // PRO-352 (21.09): while a machine is away, what is typed stays, and nothing goes until the person sends it once it is back.
  it("keeps a prompt typed while its machine is away, and sends it only when the person does after it is back", async () => {
    const onSend = vi.fn();
    const view = render(<HistoryComposer onSend={onSend} held="Can't send until Mac mini is back" />);
    expect(field().disabled).toBe(false);
    expect(field().placeholder).toBe("Can't send until Mac mini is back");
    type("check the relay e2e again");
    press("Enter");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);
    expect(onSend).not.toHaveBeenCalled();
    expect(field().value).toBe("check the relay e2e again");

    // Back: nothing was queued, and the prompt goes when the person sends it.
    view.rerender(<HistoryComposer onSend={onSend} />);
    expect(onSend).not.toHaveBeenCalled();
    expect(field().value).toBe("check the relay e2e again");
    press("Enter");
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("check the relay e2e again", []));
  });

  it("clears the composer after an ordinary send, and Shift+Return still does not send", async () => {
    const onSend = vi.fn();
    render(<HistoryComposer onSend={onSend} />);
    type("a new message");
    press("Enter", { shiftKey: true });
    expect(onSend).not.toHaveBeenCalled();
    press("Enter");
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("a new message", []));
    await waitFor(() => expect(field().value).toBe(""));
  });

  describe("with the reader's own keys (Settings → Shortcuts)", () => {
    afterEach(() => setPrefs({ shortcuts: {} }));

    it("sends on the chosen key, and Return then only breaks the line", async () => {
      // `mod` is Ctrl in jsdom, which is not a Mac.
      setPrefs({ shortcuts: { "composer.send": ["mod+enter"] } });
      const onSend = vi.fn();
      render(<HistoryComposer onSend={onSend} followUps="now" />);
      type("a new message");
      // Not taken by the composer: the textarea breaks the line itself.
      expect(press("Enter")).toBe(false);
      expect(onSend).not.toHaveBeenCalled();
      expect(press("Enter", { ctrlKey: true })).toBe(true);
      await waitFor(() => expect(onSend).toHaveBeenCalledWith("a new message", []));
    });

    it.each(["now", "hold"] as const)("uses a rebound alternate shortcut with %s and releases the old key", async followUps => {
      setPrefs({ shortcuts: { "composer.sendAlternate": ["mod+shift+enter"] } });
      const onSend = vi.fn();
      render(<HistoryComposer onSend={onSend} followUps={followUps} />);
      type("a new message");
      expect(press("Enter", { ctrlKey: true })).toBe(false);
      expect(onSend).not.toHaveBeenCalled();
      expect(press("Enter", { ctrlKey: true, shiftKey: true })).toBe(true);
      await waitFor(() => expect(onSend).toHaveBeenCalledWith("a new message", [], true));
    });

    it("does not claim the alternate key in a composer without held follow-ups", () => {
      const onSend = vi.fn();
      render(<HistoryComposer onSend={onSend} />);
      type("a new message");
      expect(press("Enter", { ctrlKey: true })).toBe(false);
      expect(onSend).not.toHaveBeenCalled();
    });

    it("does not send at all when Send has no key", () => {
      setPrefs({ shortcuts: { "composer.send": [] } });
      const onSend = vi.fn();
      render(<HistoryComposer onSend={onSend} />);
      type("a new message");
      expect(press("Enter")).toBe(false);
      expect(onSend).not.toHaveBeenCalled();
    });

    it("breaks the line on a New line key that is not Return", () => {
      setPrefs({ shortcuts: { "composer.newLine": ["mod+j"] } });
      render(<HistoryComposer onSend={vi.fn()} />);
      type("one two", 3);
      expect(!fireEvent.keyDown(field(), { key: "j", code: "KeyJ", ctrlKey: true })).toBe(true);
      expect(field().value).toBe("one\n two");
      expect(field().selectionStart).toBe(4);
    });

    it("recalls messages on the chosen keys, and the arrows only move the caret", () => {
      setPrefs({ shortcuts: { "composer.historyPrevious": ["mod+up"], "composer.historyNext": ["mod+down"] } });
      render(<HistoryComposer />);
      expect(press("ArrowUp")).toBe(false);
      expect(field().value).toBe("");
      expect(press("ArrowUp", { ctrlKey: true })).toBe(true);
      expect(field().value).toBe("third message");
      expect(press("ArrowDown", { ctrlKey: true })).toBe(true);
      expect(field().value).toBe("");
    });

    it("runs Send from the command palette whatever its key is", async () => {
      setPrefs({ shortcuts: { "composer.send": [] } });
      const onSend = vi.fn();
      render(<HistoryComposer onSend={onSend} />);
      type("a new message");
      sendShortcut("composer.send", field());
      await waitFor(() => expect(onSend).toHaveBeenCalledWith("a new message", []));
    });
  });

  it("an open @ or / menu takes the arrows", async () => {
    invoke.mockImplementation(async (command: string) => {
      if (command === "list_slash_commands") return [{ name: "compact", description: "", source: "builtin" }, { name: "clear", description: "", source: "builtin" }];
      if (command === "search_files") return [{ path: "src/a.ts", name: "a.ts", score: 1 }, { path: "src/b.ts", name: "b.ts", score: 1 }];
      return null;
    });
    render(<HistoryComposer cwd="/repo" />);
    const selected = () => screen.getAllByRole("option").find((option) => option.getAttribute("aria-selected") === "true")?.textContent;

    type("@");
    await screen.findByText("b.ts");
    expect(selected()).toContain("a.ts");
    expect(press("ArrowDown")).toBe(true);
    expect(selected()).toContain("b.ts");
    expect(press("ArrowUp")).toBe(true);
    expect(selected()).toContain("a.ts");
    expect(field().value).toBe("@");

    type("/");
    await screen.findByText("/clear");
    press("ArrowUp");
    expect(selected()).toContain("/clear");
    expect(field().value).toBe("/");

    // Escape shuts the menu; the arrows are the history's again.
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    press("ArrowUp");
    expect(field().value).toBe("third message");
  });

  // The flake behind four blocked merges: the list's arrival used to queue a "back to the first row" in a
  // passive effect, and a key that landed after the rows were painted but before that effect ran was
  // answered first and then undone by it.
  it("a key pressed in the frame the @ list arrives still moves the highlight", async () => {
    let deliver: (hits: { path: string; name: string; score: number }[]) => void = () => {};
    invoke.mockImplementation((command: string) => (command === "search_files" ? new Promise((resolve) => (deliver = resolve)) : Promise.resolve(command === "list_slash_commands" ? [] : null)));
    render(<HistoryComposer cwd="/repo-race" />);
    const selected = () => screen.getAllByRole("option").find((option) => option.getAttribute("aria-selected") === "true")?.textContent;

    type("@");
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("search_files", expect.anything()));

    // Outside act, as in the app: React commits the rows, and runs the commit's passive effects in a
    // later task. The observer's callback is the first thing to run after the commit, before them.
    const scope = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const acting = scope.IS_REACT_ACT_ENVIRONMENT;
    scope.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      await new Promise<void>((resolve) => {
        const painted = new MutationObserver(() => {
          if (!screen.queryByText("b.ts")) return;
          painted.disconnect();
          field().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
          resolve();
        });
        painted.observe(document.body, { childList: true, subtree: true });
        deliver([{ path: "src/a.ts", name: "a.ts", score: 1 }, { path: "src/b.ts", name: "b.ts", score: 1 }]);
      });
      // Let the commit's passive effects and the key's own render run.
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      scope.IS_REACT_ACT_ENVIRONMENT = acting;
    }
    await act(async () => {});
    expect(selected()).toContain("b.ts");
  });

  it("offers saved snippets under / by name, and choosing one puts its text in (PRO-379)", async () => {
    act(() => setPrefs({ promptSnippets: [{ id: "a", name: "review-pr", text: "Review the open PR.\nList risks." }] }));
    try {
      const list = { commands: [{ name: "compact", description: "Shorten", source: "builtin" as const }], note: null };
      function CloudComposer() {
        const [draft, setDraft] = useState("");
        return <Composer tab={tab} commands={{ key: "cloud|snippets", known: () => null, load: async () => list }} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
      }
      render(<CloudComposer />);
      const box = screen.getByRole("textbox") as HTMLTextAreaElement;
      fireEvent.change(box, { target: { value: "/", selectionStart: 1 } });
      await waitFor(() => expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["/review-prReview the open PR.Snippet", "/compactShorten"]));
      fireEvent.change(box, { target: { value: "/rev", selectionStart: 4 } });
      fireEvent.mouseDown(await screen.findByRole("option", { name: /review-pr/ }));
      await waitFor(() => expect(box.value).toBe("Review the open PR.\nList risks."));
    } finally { act(() => setPrefs({ promptSnippets: [] })); }
  });

  it("offers a teammate's organization snippet in the / picker, marked with the organization (PRO-154)", async () => {
    orgSnippets.list = [{ id: "s-1", name: "release", keyword: "release-notes", body: "Write release notes for this branch.", createdBy: "u-2", updatedBy: "u-2", updatedAt: "2026-11-27T00:00:00Z" }];
    act(() => setPrefs({ promptSnippets: [{ id: "a", name: "review-pr", text: "Review the open PR." }] }));
    try {
      const list = { commands: [], note: null };
      function CloudComposer() {
        const [draft, setDraft] = useState("");
        return <Composer tab={tab} commands={{ key: "cloud|org-snippets", known: () => null, load: async () => list }} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
      }
      render(<CloudComposer />);
      const box = screen.getByRole("textbox") as HTMLTextAreaElement;
      fireEvent.change(box, { target: { value: "/", selectionStart: 1 } });
      await waitFor(() => expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["/review-prReview the open PR.Snippet", "/release-notesWrite release notes for this branch.Fixture Labs"]));
      fireEvent.mouseDown(screen.getByRole("option", { name: /release-notes/ }));
      await waitFor(() => expect(box.value).toBe("Write release notes for this branch."));
    } finally {
      orgSnippets.list = null;
      act(() => setPrefs({ promptSnippets: [] }));
    }
  });

  it("asks for a snippet's {{variables}} and inserts the filled text", async () => {
    act(() => setPrefs({ promptSnippets: [{ id: "a", name: "review-pr", text: "Review {{pr}} for {{team}}." }] }));
    try {
      const list = { commands: [], note: null };
      function CloudComposer() {
        const [draft, setDraft] = useState("");
        return <Composer tab={tab} commands={{ key: "cloud|snippet-vars", known: () => null, load: async () => list }} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
      }
      render(<CloudComposer />);
      const box = screen.getByRole("textbox") as HTMLTextAreaElement;
      fireEvent.change(box, { target: { value: "/rev", selectionStart: 4 } });
      fireEvent.mouseDown(await screen.findByRole("option", { name: /review-pr/ }));
      fireEvent.change(await screen.findByLabelText("pr"), { target: { value: "#7" } });
      fireEvent.change(screen.getByLabelText("team"), { target: { value: "web" } });
      fireEvent.click(screen.getByRole("button", { name: "Insert" }));
      await waitFor(() => expect(box.value).toBe("Review #7 for web."));
      expect(screen.queryByText("Fill in the snippet")).toBeNull();
    } finally { act(() => setPrefs({ promptSnippets: [] })); }
  });

  it("opens the AI Editor from its shortcut, applies the result and undoes it", async () => {
    const aiEditor = { run: vi.fn(async () => "Fix the prompt"), cancel: vi.fn() };
    function EditorComposer() {
      const [draft, setDraft] = useState("fix teh prompt");
      return <Composer tab={tab} aiEditor={aiEditor} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
    }
    render(<EditorComposer />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    act(() => sendShortcut("composer.aiEditor", box));
    fireEvent.click(await screen.findByTestId("ai-editor-run"));
    fireEvent.click(await screen.findByTestId("ai-editor-apply"));
    await waitFor(() => expect(box.value).toBe("Fix the prompt"));
    fireEvent.click(within(screen.getByTestId("ai-editor-applied")).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(box.value).toBe("fix teh prompt"));
  });

  it("restores the original draft on Ctrl+Z after AI Editor Apply and edits only the active selection", async () => {
    const aiEditor = { run: vi.fn(async () => "the prompt"), cancel: vi.fn() };
    function EditorComposer() {
      const [draft, setDraft] = useState("please fix teh prompt now");
      return <Composer tab={tab} aiEditor={aiEditor} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
    }
    render(<EditorComposer />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    box.focus();
    box.setSelectionRange(11, 21);
    fireEvent.select(box);
    act(() => sendShortcut("composer.aiEditor", box));
    fireEvent.click(await screen.findByTestId("ai-editor-run"));
    expect(aiEditor.run).toHaveBeenCalledWith({ kind: "fix" }, "teh prompt", expect.any(String));
    fireEvent.click(await screen.findByTestId("ai-editor-apply"));
    await waitFor(() => expect(box.value).toBe("please fix the prompt now"));
    fireEvent.keyDown(box, { key: "z", ctrlKey: true });
    await waitFor(() => expect(box.value).toBe("please fix teh prompt now"));
  });

  it("searches the chat's earlier messages from its shortcut and puts the picked one in the draft", async () => {
    const history = ["fix the login bug", "add tests"];
    function SearchComposer() {
      const [draft, setDraft] = useState("");
      return <Composer tab={tab} history={history} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
    }
    render(<SearchComposer />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    act(() => sendShortcut("composer.historySearch", box));
    const search = await screen.findByRole("combobox", { name: "Search messages" });
    fireEvent.change(search, { target: { value: "login" } });
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(box.value).toBe("fix the login bug"));
    expect(screen.queryByRole("combobox", { name: "Search messages" })).toBeNull();
  });

  it("lists a cloud tab's commands from its source instead of the local CLI, and says why some are missing", async () => {
    const list = { commands: [{ name: "compact", description: "Shorten", source: "builtin" as const }], note: "Other commands need someone who can approve permissions." };
    const load = vi.fn(async () => list);
    function CloudComposer({ sourceKey }: { sourceKey: string }) {
      const [draft, setDraft] = useState("");
      return <Composer tab={tab} commands={{ key: sourceKey, known: () => null, load }} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
    }
    const view = render(<CloudComposer sourceKey="cloud|restricted|live" />);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/", selectionStart: 1 } });
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual(["/compactShorten"]);
    expect(screen.getByTestId("picker-note").textContent).toBe(list.note);
    // A command that is not offered: the list stays to say why, with nothing to pick.
    fireEvent.change(box, { target: { value: "/model", selectionStart: 6 } });
    expect(screen.queryAllByRole("option")).toEqual([]);
    expect(screen.getByRole("listbox").textContent).toContain(list.note);
    // The same source on a later render is not read again; another one is.
    view.rerender(<CloudComposer sourceKey="cloud|restricted|live" />);
    expect(load).toHaveBeenCalledTimes(1);
    view.rerender(<CloudComposer sourceKey="cloud|all|live" />);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(invoke).not.toHaveBeenCalledWith("list_slash_commands", expect.anything());
  });

  it("lists a cloud tab's files from its source, and completes the mention with the path on the workspace", async () => {
    const search = vi.fn(async (query: string) => (query === "log" ? [{ path: "src/auth/login.rs", name: "login.rs", score: 1 }] : [{ path: "README.md", name: "README.md", score: 0 }]));
    function CloudComposer({ connected }: { connected: boolean }) {
      const [draft, setDraft] = useState("");
      return <Composer tab={tab} files={connected ? { key: "cloud:o:w|s-1", search } : null} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
    }
    const view = render(<CloudComposer connected />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    // The + menu mention action opens the list on the shallowest files, as a bare `@` does locally.
    await openPlusMenu();
    fireEvent.click(screen.getByTestId("composer-overflow-mention"));
    expect((await screen.findByRole("option")).textContent).toContain("README.md");
    fireEvent.change(box, { target: { value: "read @log", selectionStart: 9 } });
    await waitFor(() => expect(screen.getByRole("option").textContent).toContain("src/auth/login.rs"));
    expect(search).toHaveBeenLastCalledWith("log", 30);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(box.value).toBe("read @src/auth/login.rs ");
    expect(invoke).not.toHaveBeenCalledWith("search_files", expect.anything());
    // Not connected: no list and no mention action, and nothing is asked.
    view.rerender(<CloudComposer connected={false} />);
    await openPlusMenu();
    expect(screen.queryByTestId("composer-overflow-mention")).toBeNull();
    search.mockClear();
    fireEvent.change(box, { target: { value: "read @", selectionStart: 6 } });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(search).not.toHaveBeenCalled();
  });

  it("asks a cloud tab's source again when the reader starts a command and the list is still empty", async () => {
    const lists = [Promise.reject(new Error("unavailable")), Promise.resolve({ commands: [], note: null }), Promise.resolve({ commands: [{ name: "compact", description: "", source: "builtin" as const }], note: null })];
    lists[0]!.catch(() => undefined);
    const load = vi.fn(() => lists[Math.min(load.mock.calls.length - 1, 2)]!);
    function CloudComposer() {
      const [draft, setDraft] = useState("");
      return <Composer tab={tab} commands={{ key: "cloud|all|live", known: () => null, load }} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
    }
    render(<CloudComposer />);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    // The CLI had not answered; then it listed nothing; the third `/` gets the list.
    fireEvent.change(box, { target: { value: "/", selectionStart: 1 } });
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("listbox")).toBeNull();
    fireEvent.change(box, { target: { value: "", selectionStart: 0 } });
    fireEvent.change(box, { target: { value: "/", selectionStart: 1 } });
    expect((await screen.findByRole("option")).textContent).toBe("/compact");
    expect(load).toHaveBeenCalledTimes(3);
    // With a list in hand, starting a command asks nobody.
    fireEvent.change(box, { target: { value: "", selectionStart: 0 } });
    fireEvent.change(box, { target: { value: "/c", selectionStart: 2 } });
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("a cloud tab with no source and no directory has no command list", () => {
    render(<TestComposer onSend={vi.fn()} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "/", selectionStart: 1 } });
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("an empty menu (no match) takes the arrows too", async () => {
    invoke.mockImplementation(async (command: string) => (command === "list_slash_commands" ? [{ name: "compact", description: "", source: "builtin" }] : []));
    render(<HistoryComposer cwd="/repo-empty" />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("list_slash_commands", expect.anything()));
    type("/zzz");
    await screen.findByText("No matching command");
    expect(press("ArrowUp")).toBe(false);
    expect(field().value).toBe("/zzz");
  });

  it("a recalled /command does not open its menu, so the arrows keep walking", async () => {
    invoke.mockImplementation(async (command: string) => (command === "list_slash_commands" ? [{ name: "compact", description: "", source: "builtin" }] : []));
    render(<HistoryComposer cwd="/repo-slash" history={["earlier", "/compact"]} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("list_slash_commands", expect.anything()));
    await Promise.resolve();

    press("ArrowUp");
    expect(field().value).toBe("/compact");
    expect(screen.queryByRole("listbox")).toBeNull();
    press("ArrowUp");
    expect(field().value).toBe("earlier");
  });

  it("the model and permission menus take the arrows while open", async () => {
    render(<HistoryComposer />);
    mouseClick(screen.getByRole("button", { name: /Default/, hidden: true }));
    await screen.findByRole("menu");
    expect(press("ArrowUp")).toBe(false);
    expect(field().value).toBe("");
    mouseClick(screen.getByRole("button", { name: /Default/, hidden: true }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    await openPlusMenu();
    mouseClick(screen.getByRole("button", { name: /^Permission mode/, hidden: true }));
    await screen.findByRole("menu");
    expect(press("ArrowUp")).toBe(false);
    expect(field().value).toBe("");
    mouseClick(screen.getByRole("button", { name: /^Permission mode/, hidden: true }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    press("ArrowUp");
    expect(field().value).toBe("third message");
  });

  it("is back after a remount, and a remount while browsing still returns the draft", () => {
    const first = render(<HistoryComposer />);
    type("typed before the switch");
    press("ArrowUp");
    expect(field().value).toBe("third message");
    first.unmount();

    render(<HistoryComposer />);
    expect(field().value).toBe("third message");
    press("ArrowUp");
    expect(field().value).toBe("second message");
    press("ArrowDown");
    press("ArrowDown");
    expect(field().value).toBe("typed before the switch");
  });

  it("keeps each tab's history and place apart", () => {
    render(
      <>
        <HistoryComposer id="tab-a" history={["from a"]} />
        <HistoryComposer id="tab-b" history={["from b"]} />
      </>,
    );
    const [a, b] = Array.from(document.querySelectorAll("textarea"));
    fireEvent.keyDown(a, { key: "ArrowUp" });
    fireEvent.keyDown(b, { key: "ArrowUp" });
    expect([a.value, b.value]).toEqual(["from a", "from b"]);
  });
});

describe("sentMessages", () => {
  let seq = 0;
  const user = (text: string, queued = false, ts = "2026-10-01T10:00:00Z") => ({ id: `e${++seq}`, seq, sessionId: "s", tabId: "t", harness: "codex", ts, payload: { type: "user_message" as const, text, queued } });
  const done = () => ({ id: `e${++seq}`, seq, sessionId: "s", tabId: "t", harness: "codex", ts: "2026-10-01T10:00:00Z", payload: { type: "turn_completed" as const, status: "ok" as const, authFailed: false } });
  const entry = (text: string, state: string, createdAt: number, kind = "send") => ({ clientCommandId: `c${++seq}`, tabId: "t", kind, text, state, createdAt, updatedAt: createdAt }) as never;

  it("lists a tab's prompts and the follow-ups queued behind a running turn, in order", () => {
    const transcript = buildTranscript([user("one"), done(), user("two"), user("queued while working", true)] as never, true);
    expect(sentMessages(transcript)).toEqual(["one", "two", "queued while working"]);
  });

  it("adds a cloud tab's mailbox commands and queued follow-ups that the transcript does not hold yet", () => {
    const transcript = buildTranscript([user("one", false, "2026-10-01T10:00:00Z"), done()] as never, false);
    const at = Date.parse("2026-10-01T10:05:00Z");
    const history = sentMessages(transcript, {
      entries: [
        entry("queued in the mailbox", "queued", at + 2),
        entry("not sent yet", "unsent", at + 1),
        entry("steered", "outcome-unknown", at + 3, "steer"),
        entry("one", "applied", at),
        entry("", "queued", at, "stop"),
        entry("allow", "queued", at, "permission-decision"),
      ],
      followUps: [{ text: "follow-up on the runtime" }],
    });
    // What ended without reaching the agent sits where it was written; what the runtime queued comes before what is still on its way.
    expect(history).toEqual(["one", "steered", "follow-up on the runtime", "not sent yet", "queued in the mailbox"]);
  });

  it("lists a repeated message once, where it was last sent, and leaves out the app's recovery prompt", () => {
    const transcript = buildTranscript([user("again"), done(), user("other"), done(), user(RECOVERY_PROMPT), done(), user("again"), done()] as never, false);
    expect(sentMessages(transcript)).toEqual(["other", "again"]);
  });

  it("leaves out a compaction's summary, as the agent writes it now and as an older log holds it (#524)", () => {
    const summary = "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.";
    const event = (payload: object) => ({ id: `e${++seq}`, seq, sessionId: "s", tabId: "t", harness: "claude", ts: "2026-10-01T10:00:00Z", payload });
    const compacted = () => event({ type: "context_compacted", preTokens: 219942, postTokens: 13790 });
    const transcript = buildTranscript([user("one"), done(), compacted(), event({ type: "compaction_summary", text: summary }), user("two"), done(), compacted(), user(summary)] as never, false);
    expect(sentMessages(transcript)).toEqual(["one", "two"]);
  });
});

describe("autocorrect in the composer (#525)", () => {
  const CORRECTIONS = ["spellcheck", "autocorrect", "autocapitalize"];
  const correctionsOf = (box: HTMLTextAreaElement) => Object.fromEntries(CORRECTIONS.filter((name) => box.hasAttribute(name)).map((name) => [name, box.getAttribute(name)]));

  afterEach(() => act(() => setPrefs({ autocorrect: false })));

  it("turns the system's corrections off while the setting is off, and follows it at once in an open composer", () => {
    act(() => setPrefs({ autocorrect: false }));
    render(<TestComposer onSend={vi.fn()} />);
    const box = document.querySelector<HTMLTextAreaElement>("[data-composer]")!;
    expect(correctionsOf(box)).toEqual({ spellcheck: "false", autocorrect: "off", autocapitalize: "off" });

    // On sets none of them, so the browser and the system's keyboard settings decide, as for any text box.
    act(() => setPrefs({ autocorrect: true }));
    expect(document.querySelector("[data-composer]")).toBe(box);
    expect(correctionsOf(box)).toEqual({});

    act(() => setPrefs({ autocorrect: false }));
    expect(correctionsOf(box)).toEqual({ spellcheck: "false", autocorrect: "off", autocapitalize: "off" });
  });
});

// #637: hold the delivery promise independently of any agent response.
// #727: the message leaves the composer as Send is pressed; the chat draws it as sending.
describe("pending send acknowledgment", () => {
  it.each(["/goal Reduce p95 latency below 120 ms", "/goal pause", "/goal resume", "/goal clear"])("passes %s through to Codex unchanged", async (command) => {
    const onSend = vi.fn();
    render(<TestComposer onSend={onSend} />);
    const field = screen.getByRole("textbox");
    fireEvent.change(field, { target: { value: command } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith(command, []));
  });

  // PRO-380 (03.20): a bare /goal says nothing to set; it stays, with the composer edged red and a hint under it.
  it.each(["/goal", "/goal   "])("keeps %j in a Codex composer and says what is missing", async (command) => {
    const onSend = vi.fn();
    render(<TestComposer onSend={onSend} />);
    const field = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: command } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect((await screen.findByRole("alert")).textContent).toBe("Type a goal after /goal, like “/goal ship saved views with tests”");
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(field.value).toBe(command);
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "/goal ship it" } });
    expect(screen.queryByTestId("goal-missing")).toBeNull();
    fireEvent.change(field, { target: { value: "/goal" } });
    // Said again only when it is sent again.
    expect(screen.queryByTestId("goal-missing")).toBeNull();
  });

  it("does not send a /goal to Claude Code and offers a Codex tab", async () => {
    const { getErrorToasts, dismissError } = await import("@/lib/errorToasts");
    const onSend = vi.fn();
    const openCodex = vi.fn();
    function Claude() {
      const [draft, setDraft] = useState("");
      return <Composer tab={{ ...tab, harness: "claude", title: "Review saved views" }} busy={false} draft={draft} onDraftChange={setDraft} onSend={onSend} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} onOpenCodexTab={openCodex} />;
    }
    render(<Claude />);
    const field = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "/goal Keep the overview tests green" } });
    fireEvent.keyDown(field, { key: "Enter" });
    const toast = getErrorToasts().at(-1)!;
    expect(toast.title).toBe("Goals work in Codex tabs only");
    expect(toast.action).toBe("“Review saved views” runs Claude Code, which has no goals. Your text is still in the composer");
    expect(toast.icon).toBe("target");
    expect(toast.copy).toBe(false);
    toast.actions![0].run();
    expect(openCodex).toHaveBeenCalled();
    expect(field.value).toBe("/goal Keep the overview tests green");
    expect(onSend).not.toHaveBeenCalled();
    dismissError(toast.id);
  });

  it.each(["click", "keyboard"])("hands the message on at once from a %s, and submits once until acceptance", async (action) => {
    let accept!: () => void;
    const onSend = vi.fn(() => new Promise<void>((resolve) => { accept = resolve; }));
    render(<TestComposer onSend={onSend} />);
    const pending = renderHook(() => useComposerSend(tab.id));
    const field = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "hello" } });
    if (action === "click") fireEvent.click(screen.getByRole("button", { name: "Send" }));
    else fireEvent.keyDown(field, { key: "Enter" });
    expect(field.value).toBe("");
    expect(pending.result.current.pending?.message).toEqual({ text: "hello", images: [], pressedAt: expect.any(Number), afterSeq: 0 });
    expect(screen.getByRole("button", { name: "Sending" }).hasAttribute("disabled")).toBe(true);
    // The next one can be written meanwhile, and goes once this one is in.
    fireEvent.change(field, { target: { value: "next" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(onSend).toHaveBeenCalledExactlyOnceWith("hello", []);
    expect(field.value).toBe("next");
    await act(async () => accept());
    expect(pending.result.current.pending).toBeNull();
    expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(false);
    expect(field.value).toBe("next");
  });

  it.each(["next draft", "", "hello"])("preserves edits ending in %j after acceptance", async (next) => {
    let accept!: () => void;
    render(<TestComposer onSend={() => new Promise<void>((resolve) => { accept = resolve; })} />);
    const field = screen.getByRole("textbox");
    fireEvent.change(field, { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    fireEvent.change(field, { target: { value: "intermediate edit" } });
    fireEvent.change(field, { target: { value: next } });
    await act(async () => accept());
    expect((field as HTMLTextAreaElement).value).toBe(next);
  });

  it.each([
    ["", "hello"],
    ["next", "hello\n\nnext"],
    ["hello, again", "hello, again"],
  ])("puts a refused message back without resending it, typed meanwhile %j", async (typed, back) => {
    let refuse!: (error: Error) => void;
    const onSend = vi.fn(() => new Promise<void>((_, reject) => { refuse = reject; }));
    render(<TestComposer onSend={onSend} />);
    const field = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    if (typed) fireEvent.change(field, { target: { value: typed } });
    await act(async () => refuse(new Error("delivery uncertain")));
    expect(field.value).toBe(back);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Send" }).hasAttribute("disabled")).toBe(false);
  });
});

it("sets an image aside while it is sent, and puts the very same image back when the send is refused", async () => {
  let refuse!: (error: Error) => void;
  openDialog.mockResolvedValueOnce(["/tmp/first.png"]);
  nativeFiles(() => ({ name: "first.png", mediaType: "image/png", data: "AQID" }));
  const onSend = vi.fn()
    .mockImplementationOnce(() => new Promise<void>((_, reject) => { refuse = reject; }))
    .mockImplementationOnce(async () => {});
  render(<TestComposer onSend={onSend} />);
  await clickAttach();
  await screen.findByTitle("first.png");
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(screen.queryByTitle("first.png")).toBeNull();
  await act(async () => refuse(new Error("delivery uncertain")));
  expect(screen.getByTitle("first.png")).toBeTruthy();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
  const [first, again] = (onSend.mock.calls as unknown as [string, object[]][]).map(([, images]) => images);
  expect(again[0]).toBe(first[0]);
  expect(screen.queryByTitle("first.png")).toBeNull();
});

it("retains an image added while an earlier image is being sent", async () => {
  let accept!: () => void;
  let imageId = 0;
  vi.mocked(crypto.randomUUID).mockImplementation(() => `image-${++imageId}` as ReturnType<typeof crypto.randomUUID>);
  openDialog.mockResolvedValueOnce(["/tmp/first.png"]).mockResolvedValueOnce(["/tmp/next.png"]);
  nativeFiles((path) => ({ name: path.endsWith("first.png") ? "first.png" : "next.png", mediaType: "image/png", data: "AQID" }));
  const onSend = vi.fn(() => new Promise<void>((resolve) => { accept = resolve; }));
  render(<TestComposer onSend={onSend} />);
  await clickAttach();
  await screen.findByTitle("first.png");
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await clickAttach();
  await screen.findByTitle("next.png");
  await act(async () => accept());
  expect(screen.queryByTitle("first.png")).toBeNull();
  expect(screen.getByTitle("next.png")).toBeTruthy();
  expect(onSend).toHaveBeenCalledExactlyOnceWith("", [{ name: "first.png", mediaType: "image/png", data: "AQID" }]);
});

// PRO-230: the note is a draft until the send succeeds, even after editing it.
describe("review comment delivery", () => {
  it("marks the captured revision only after success, and restores it on refusal", async () => {
    const { addReviewsToChat } = await import("@/lib/reviewComments");
    const { getDraft, setDraft, useDraft } = await import("@/lib/drafts");
    const reviewTab = { ...tab, id: "review-delivery" };
    function Field({ onSend }: { onSend: () => Promise<void> }) {
      const draft = useDraft(reviewTab.id);
      return <Composer tab={reviewTab} busy={false} draft={draft} onDraftChange={(text) => setDraft(reviewTab.id, text)} onSend={onSend} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
    }
    invoke.mockResolvedValue([]);
    setDraft(reviewTab.id, "");
    addReviewsToChat("workspace", reviewTab.id, [{ id: "note", revision: 7, path: "a.ts", side: "after", startLine: 1, endLine: 1, lineText: "code", note: "Rename", sent: false, outdated: false }]);
    let accept!: () => void, refuse!: (error: Error) => void;
    const onSend = vi.fn(() => new Promise<void>((resolve, reject) => { accept = resolve; refuse = reject; }));
    render(<Field onSend={onSend} />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: getDraft(reviewTab.id).replace("Rename", "Rename clearly") } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(getDraft(reviewTab.id)).toBe("");
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "review_comments")).toHaveLength(0);
    await act(async () => refuse(new Error("not sent")));
    expect(getDraft(reviewTab.id)).toContain("Rename clearly");
    expect(invoke.mock.calls.filter(([cmd]) => cmd === "review_comments")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await act(async () => accept());
    const calls = invoke.mock.calls.filter(([cmd]) => cmd === "review_comments");
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toMatchObject({ workspace: "workspace", action: { type: "sent", comments: [{ id: "note", revision: 7 }] } });
  });

  it("shows each waiting comment as a chip that selects its text, and takes out only the one whose × is pressed", async () => {
    const { addReviewsToChat } = await import("@/lib/reviewComments");
    const { getDraft, setDraft, useDraft } = await import("@/lib/drafts");
    const id = "review-chips";
    function Field({ onSend }: { onSend: () => Promise<void> }) {
      return <Composer tab={{ ...tab, id }} busy={false} draft={useDraft(id)} onDraftChange={(text) => setDraft(id, text)} onSend={onSend} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
    }
    invoke.mockResolvedValue([]);
    setDraft(id, "Please look at these.");
    addReviewsToChat("workspace", id, ["a", "b", "c"].map((name, i) => ({ id: name, revision: 1, path: `src/${name}.ts`, side: "after" as const, startLine: i + 1, endLine: i + 1, lineText: "code", note: `Rename ${name}`, sent: false, outdated: false })));
    render(<Field onSend={async () => {}} />);
    expect(screen.getAllByTestId("review-chip").map((chip) => chip.textContent)).toEqual(["a.ts:1", "b.ts:2", "c.ts:3"]);

    fireEvent.click(screen.getByRole("button", { name: "Show the comment on src/b.ts:2 in the message" }));
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    expect(document.activeElement).toBe(box);
    expect(box.value.slice(box.selectionStart, box.selectionEnd)).toBe("src/b.ts:2 (after)\n> code\n\nRename b");

    fireEvent.click(screen.getByRole("button", { name: "Remove the comment on src/b.ts:2" }));
    expect(screen.getAllByTestId("review-chip").map((chip) => chip.textContent)).toEqual(["a.ts:1", "c.ts:3"]);
    expect(getDraft(id)).toContain("Please look at these.");
    expect(getDraft(id)).not.toContain("Rename b");

    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(invoke.mock.calls.filter(([cmd]) => cmd === "review_comments")).toHaveLength(1));
    expect(invoke.mock.calls.find(([cmd]) => cmd === "review_comments")![1]).toMatchObject({ action: { type: "sent", comments: [{ id: "a", revision: 1 }, { id: "c", revision: 1 }] } });
  });

  it("folds away what is more than six comments", async () => {
    const { addReviewsToChat } = await import("@/lib/reviewComments");
    const { getDraft, setDraft } = await import("@/lib/drafts");
    const id = "review-many";
    invoke.mockResolvedValue([]);
    setDraft(id, "");
    addReviewsToChat("workspace", id, Array.from({ length: 10 }, (_, i) => ({ id: `n${i}`, revision: 1, path: "src/a.ts", side: "after" as const, startLine: i + 1, endLine: i + 1, lineText: "code", note: "Rename", sent: false, outdated: false })));
    render(<Composer tab={{ ...tab, id }} busy={false} draft={getDraft(id)} onDraftChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />);
    expect(screen.getAllByTestId("review-chip")).toHaveLength(6);
    fireEvent.click(screen.getByRole("button", { name: "+4 more" }));
    expect(screen.getAllByTestId("review-chip")).toHaveLength(10);
  });
});

describe("while the chat waits for its usage limit", () => {
  const waiting = (onSend = vi.fn(async () => {}), onSendWithTrack = vi.fn(async () => {})) => {
    function Field() {
      const [draft, setDraft] = useState("Then add the tests");
      return <Composer tab={tab} busy={false} waitsForLimit draft={draft} onDraftChange={setDraft} onSend={onSend} onSendWithTrack={onSendWithTrack} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
    }
    render(<Field />);
    return { onSend, onSendWithTrack };
  };

  it("has the usual send button, and a sent message joins the queue without being drawn as sent too", async () => {
    let arrive = () => {};
    const { onSend, onSendWithTrack } = waiting(vi.fn(() => new Promise<void>((done) => { arrive = done; })));
    const sent = renderHook(() => useComposerSend(tab.id));
    expect(document.body.textContent).not.toMatch(/Send (at|now)/);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith("Then add the tests", []));
    // On its way, but the queue shows it: the chat draws no second one.
    expect(sent.result.current.pending).toBeTruthy();
    expect(sent.result.current.pending?.message).toBeNull();
    await act(async () => arrive());
    expect(onSendWithTrack).not.toHaveBeenCalled();
  });
});

describe.each([
  { scenario: "search is loading", draft: "Review #12", query: "12", state: "loading" },
  { scenario: "search has no match", draft: "use #fff", query: "fff", state: "empty" },
  { scenario: "GitHub returns an error", draft: "Review #12", query: "12", state: "error" },
  { scenario: "the number belongs to an issue", draft: "fix #45", query: "45", state: "empty" },
])("PR mention fallback when $scenario", ({ draft, query, state }) => {
  it.each(["Enter", "Tab"])("leaves %s to the composer or browser when no suggestion is highlighted", async (key) => {
    Element.prototype.scrollIntoView = vi.fn();
    invoke.mockImplementation(async (command: string) => {
      if (command === "pr_search") {
        if (state === "loading") return new Promise(() => {});
        if (state === "error") throw new Error("GitHub unavailable");
      }
      return [];
    });
    const onSend = vi.fn();
    render(<TestComposer cwd="/repo" onSend={onSend} />);
    const field = screen.getByRole("textbox");
    fireEvent.change(field, { target: { value: draft } });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("pr_search", { cwd: "/repo", query }));
    await screen.findByText(state === "loading" ? "Searching pull requests…" : state === "error" ? "GitHub unavailable" : "No matching pull requests");
    expect(screen.queryByRole("option")).toBeNull();

    const allowedDefault = fireEvent.keyDown(field, { key });
    if (key === "Enter") {
      await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith(draft, []));
      expect((field as HTMLTextAreaElement).value).toBe("");
    } else {
      expect(allowedDefault).toBe(true);
      expect(onSend).not.toHaveBeenCalled();
      expect((field as HTMLTextAreaElement).value).toBe(draft);
    }
    expect(invoke.mock.calls.some(([command]) => command === "pr_attach")).toBe(false);
  });
});

it.each([false, true])("sends a new unmatched token while a canceled attachment request is still pending (Escape=%s)", async (escape) => {
  Element.prototype.scrollIntoView = vi.fn();
  let finish!: (path: string) => void;
  invoke.mockImplementation(async (command: string, args: { query?: string }) => {
    if (command === "pr_search" && args.query === "12") return [{ number: 12, title: "Fix parser", author: "alice", state: "OPEN" }];
    if (command === "pr_attach") return new Promise<string>((resolve) => { finish = resolve; });
    return [];
  });
  const onSend = vi.fn();
  render(<TestComposer cwd="/repo" onSend={onSend} />);
  const field = screen.getByRole("textbox");
  fireEvent.change(field, { target: { value: "Review #12" } });
  fireEvent.mouseDown(await screen.findByRole("option", { name: /#12 Fix parser/ }));
  if (escape) fireEvent.keyDown(field, { key: "Escape" });
  fireEvent.change(field, { target: { value: "fix #45" } });
  await screen.findByText("No matching pull requests");
  expect(fireEvent.keyDown(field, { key: "Tab" })).toBe(true);
  fireEvent.keyDown(field, { key: "Enter" });
  await waitFor(() => expect(onSend).toHaveBeenCalledExactlyOnceWith("fix #45", []));
  await act(async () => finish("/context/pr-12.md"));
  expect((field as HTMLTextAreaElement).value).toBe("");
});

it.each([false, true])("waits for PR context before sending, unless Escape cancels it (cancel=%s)", async (cancel) => {
  Element.prototype.scrollIntoView = vi.fn();
  let finish!: (path: string) => void;
  invoke.mockImplementation(async (command: string) => {
    if (command === "pr_search") return [{ number: 12, title: "Fix parser", author: "alice", state: "OPEN" }];
    if (command === "pr_attach") return new Promise<string>((resolve) => { finish = resolve; });
    return [];
  });
  const onSend = vi.fn();
  render(<TestComposer cwd="/repo" onSend={onSend} />);
  const field = screen.getByRole("textbox");
  fireEvent.change(field, { target: { value: "Review #12" } });
  fireEvent.mouseDown(await screen.findByRole("option", { name: /#12 Fix parser/ }));
  expect(invoke).toHaveBeenCalledWith("pr_attach", expect.objectContaining({ number: 12 }));
  const send = screen.getByRole("button", { name: "Send" });
  expect(send.hasAttribute("disabled")).toBe(true);
  fireEvent.click(send);
  expect(fireEvent.keyDown(field, { key: "Tab" })).toBe(true);
  fireEvent.keyDown(field, { key: "Enter" });
  expect(onSend).not.toHaveBeenCalled();
  if (cancel) fireEvent.keyDown(field, { key: "Escape" });
  else await act(async () => finish("/context/pr-12.md"));
  await waitFor(() => expect(send.hasAttribute("disabled")).toBe(false));
  fireEvent.click(send);
  await waitFor(() => expect(onSend).toHaveBeenCalledWith(cancel ? "Review #12" : "Review @/context/pr-12.md", []));
  if (cancel) await act(async () => finish("/context/pr-12.md"));
});

// PRO-352: a held composer (its machine is away) sends nothing, Compact included.
it("does not compact while its machine is away", async () => {
  const send = vi.fn();
  render(<Composer tab={tab} busy={false} draft="" onDraftChange={vi.fn()} onSend={send} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} contextUsed={90000} contextMax={100000} heldReason="Can't send until Mac mini is back" />);
  await openPlusMenu();
  fireEvent.click(screen.getByRole("button", { name: "Context 90% used" }));
  const dialog = await screen.findByRole("dialog", { name: "Context and session details" });
  const compact = within(dialog).getByRole("button", { name: "Compact now" }) as HTMLButtonElement;
  expect(compact.disabled).toBe(true);
  fireEvent.click(compact);
  expect(send).not.toHaveBeenCalled();
});

it("compacts from the ring through the CLI send path while keeping the draft", async () => {
  const send = vi.fn();
  const change = vi.fn();
  const props = { tab, busy: false, draft: "keep this draft", onDraftChange: change, onSend: send, onStop: vi.fn(), onSetModel: vi.fn(), onSetEffort: vi.fn(), onSetMode: vi.fn(), contextUsed: 90000, contextMax: 100000 };
  const view = render(<Composer {...props} />);
  await openPlusMenu();
  fireEvent.click(screen.getByRole("button", { name: "Context 90% used" }));
  const dialog = await screen.findByRole("dialog", { name: "Context and session details" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Compact now" }));
  await waitFor(() => expect(send).toHaveBeenCalledWith("/compact", []));
  expect(change).not.toHaveBeenCalled();
  view.rerender(<Composer {...props} busy />);
  await openPlusMenu();
  fireEvent.click(screen.getByRole("button", { name: "Context 90% used" }));
  const busyDialog = await screen.findByRole("dialog", { name: "Context and session details" });
  expect((within(busyDialog).getByRole("button", { name: "Compact now" }) as HTMLButtonElement).disabled).toBe(true);
});

it("does not show a proactive long-session warning banner above the composer at high token counts", () => {
  const baseProps = {
    tab,
    busy: false,
    draft: "",
    onDraftChange: vi.fn(),
    onSend: vi.fn(),
    onStop: vi.fn(),
    onSetModel: vi.fn(),
    onSetEffort: vi.fn(),
    onSetMode: vi.fn(),
  };
  const view = render(<Composer {...baseProps} contextUsed={347_000} contextMax={1_000_000} />);
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("button", { name: "Compact now" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Continue in new chat" })).toBeNull();

  view.rerender(<Composer {...baseProps} contextUsed={90_000} contextMax={100_000} />);
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("button", { name: "Compact now" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Continue in new chat" })).toBeNull();
});

describe("attaching any file (PRO-290)", () => {
  const file = (name: string, type = "text/plain", bytes: Uint8Array = new Uint8Array([1, 2, 3])) => new File([bytes], name, { type });
  const dropOn = (container: HTMLElement, files: File[]) =>
    fireEvent.drop(container.querySelector("textarea")!.parentElement!, { dataTransfer: { files, types: ["Files"] } });
  /** Every file above the draft: a refused one as a red chip, the rest with their previews (PRO-461). */
  const chips = () => [...document.querySelectorAll<HTMLElement>('[data-testid="file-chip"], [data-testid="attachment-preview"]')];
  const sentChips = () => screen.queryAllByTestId("attachment-preview");
  const nameOf = (chip: HTMLElement) => within(chip).getByTestId("attachment-name").textContent;
  /** Nine traces, the reserved name, then six more: 10 attached, 1 refused, 4 not added (screen 03.23). */
  const fifteen = () => [
    ...Array.from({ length: 9 }, (_, i) => file(`trace-${i + 1}.log`)),
    file("terminalx.json", "application/json"),
    ...Array.from({ length: 5 }, (_, i) => file(`extra-${i + 1}.log`)),
  ];

  it("attaches the first 10 of 15 dropped files, says how many were not added, and toasts the limit", async () => {
    const onSend = vi.fn();
    const { container } = render(<TestComposer onSend={onSend} />);
    const notices = renderHook(() => useAttachmentNotices());
    dropOn(container, fifteen());
    await waitFor(() => expect(chips()).toHaveLength(11));
    expect(sentChips()).toHaveLength(10);
    expect(sentChips().map(nameOf)).toEqual([...Array.from({ length: 9 }, (_, i) => `trace-${i + 1}.log`), "extra-1.log"]);
    const summary = screen.getByTestId("attachment-summary");
    expect(summary.textContent).toBe("10 attached · 1 refused · 4 not added");
    expect(within(summary).getByText("1 refused").className).toContain("text-destructive");
    expect(within(summary).getByText("4 not added").className).toContain("text-warning");
    expect(notices.result.current.find((n) => n.kind === "limit")).toMatchObject({
      title: "Only the first 10 files were attached",
      body: "You dropped 15 files. 4 weren’t added; send them in another message.",
    });
    // The count is the last offer's: removing a chip clears it.
    fireEvent.click(screen.getByRole("button", { name: "Remove trace-1.log" }));
    expect(screen.getByTestId("attachment-summary").textContent).toBe("9 attached · 1 refused");
  });

  it("shows a reserved name as a red chip marked 'reserved name', toasts its name, and never sends it", async () => {
    const onSend = vi.fn();
    const { container } = render(<TestComposer onSend={onSend} />);
    const notices = renderHook(() => useAttachmentNotices());
    dropOn(container, [file("terminalx.json", "application/json")]);
    const refused = await waitFor(() => {
      const chip = chips().find((c) => c.hasAttribute("data-refused"));
      expect(chip).toBeTruthy();
      return chip!;
    });
    expect(refused.textContent).toBe("terminalx.jsonreserved name");
    expect(within(refused).getByText("reserved name").className).toContain("text-destructive");
    // A refused chip reads red by its fill and its note, with no outline (chips in the chat are borderless).
    expect(refused.className).toContain("bg-destructive/12");
    expect(refused.className).not.toMatch(/(^|\s)border(-|\s|$)/);
    expect(notices.result.current).toEqual([expect.objectContaining({
      kind: "refused",
      title: "terminalx.json is a name TerminalX uses for session files",
      body: "Rename it, for example to terminalx.copy.json, and attach it again.",
    })]);
    expect(screen.getByTestId("attachment-summary").textContent).toBe("0 attached · 1 refused");
    // A refused chip alone is no message.
    expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(true);

    dropOn(container, [file("notes.md", "text/markdown")]);
    await screen.findByTitle("notes.md");
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    const [, , , files] = onSend.mock.calls[0] as [string, unknown[], boolean, { name: string }[]];
    expect(files.map((f) => f.name)).toEqual(["notes.md"]);
    // Once the message has gone, the chip that was refused for it goes too.
    await waitFor(() => expect(chips()).toHaveLength(0));
  });

  it("sends a file that is not an image, and an image over 5 MB, as files beside the images", async () => {
    const onSend = vi.fn();
    const { container } = render(<TestComposer onSend={onSend} />);
    const pending = renderHook(() => useComposerSend("tab-1"));
    onSend.mockImplementation(() => {
      // The message drawn as sending lists its files by name.
      expect(pending.result.current.pending?.message?.files).toEqual([{ name: "notes.md", size: 3 }, { name: "huge.png", size: 5 * 1024 * 1024 + 1 }]);
    });
    dropOn(container, [file("notes.md", "text/markdown"), file("shot.png", "image/png"), file("huge.png", "image/png", new Uint8Array(5 * 1024 * 1024 + 1))]);
    await waitFor(() => expect(chips()).toHaveLength(3));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    const [text, images, alternate, files] = onSend.mock.calls[0] as [string, { name?: string }[], boolean, { name: string; data?: string; mediaType?: string; path?: string }[]];
    expect(text).toBe("");
    expect(alternate).toBe(false);
    expect(images).toEqual([{ name: "shot.png", mediaType: "image/png", data: "AQID" }]);
    expect(files[0]).toEqual({ name: "notes.md", data: "AQID", mediaType: "text/markdown" });
    expect(files[1]).toMatchObject({ name: "huge.png", mediaType: "image/png" });
    expect(files[1].data!.length).toBeGreaterThan(5 * 1024 * 1024);
  });

  it("attaches a picked path that is not an image by its path, for the store to copy", async () => {
    openDialog.mockResolvedValue(["/Users/me/report.json"]);
    nativeFiles();
    const onSend = vi.fn();
    render(<TestComposer onSend={onSend} />);
    await clickAttach();
    expect(await screen.findByTitle("report.json")).toBeTruthy();
    expect(invoke.mock.calls.some(([command]) => command === "read_image_file")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("", [], false, [{ name: "report.json", path: "/Users/me/report.json" }]));
  });

  it("puts the very same files back when the send fails, and sends them again", async () => {
    const onSend = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(undefined);
    const { container } = render(<TestComposer onSend={onSend} />);
    dropOn(container, [file("notes.md", "text/markdown"), file("shot.png", "image/png")]);
    await waitFor(() => expect(chips()).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    // Back above the draft, in their order.
    await waitFor(() => expect(chips().map(nameOf)).toEqual(["notes.md", "shot.png"]));
    await waitFor(() => expect((screen.getByRole("button", { name: "Send" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(2));
    const [first, again] = onSend.mock.calls as [string, object[], boolean, object[]][];
    expect(again[3][0]).toBe(first[3][0]);
    expect(again[1][0]).toBe(first[1][0]);
    await waitFor(() => expect(chips()).toHaveLength(0));
  });
});

describe("attachment previews (PRO-461)", () => {
  const dropOn = (container: HTMLElement, files: File[]) =>
    fireEvent.drop(container.querySelector("textarea")!.parentElement!, { dataTransfer: { files, types: ["Files"] } });

  it("shows an image as a thumbnail that opens the image viewer, and keeps its remove control", async () => {
    const { container } = render(<TestComposer onSend={vi.fn()} />);
    dropOn(container, [new File([new Uint8Array([1])], "Screenshot 1.42.png", { type: "image/png" }), new File([new Uint8Array([2])], "Screenshot 1.43.png", { type: "image/png" })]);
    const tiles = await waitFor(() => {
      const found = screen.getAllByTestId("attachment-preview");
      expect(found).toHaveLength(2);
      return found;
    });
    expect(tiles.map((tile) => tile.dataset.kind)).toEqual(["image", "image"]);
    expect(within(tiles[1]).getByRole("img", { name: "Screenshot 1.43.png" }).getAttribute("src")).toMatch(/^blob:/);
    expect(screen.getByTestId("attachment-summary").textContent).toBe("2 attached");
    const { useImageViewer, closeImageViewer } = await import("@/lib/imageViewer");
    const viewer = renderHook(() => useImageViewer());
    fireEvent.click(screen.getByRole("button", { name: "View Screenshot 1.43.png" }));
    expect(viewer.result.current?.index).toBe(1);
    expect(viewer.result.current?.images.map((image) => image.name)).toEqual(["Screenshot 1.42.png", "Screenshot 1.43.png"]);
    act(() => closeImageViewer());
    fireEvent.click(screen.getByRole("button", { name: "Remove Screenshot 1.42.png" }));
    await waitFor(() => expect(screen.getAllByTestId("attachment-preview")).toHaveLength(1));
    expect(screen.getByTestId("attachment-summary").textContent).toBe("1 attached");
  });

  it("shows a text file's first lines, and any other file's type and size", async () => {
    const { container } = render(<TestComposer onSend={vi.fn()} />);
    dropOn(container, [
      new File(["\n# Plan\n\nShip the previews.\nThen the rest.\nNot this line.\n"], "plan.md", { type: "text/markdown" }),
      new File([new Uint8Array(2048)], "spec.pdf", { type: "application/pdf" }),
    ]);
    const [text, pdf] = await waitFor(() => {
      const found = screen.getAllByTestId("attachment-preview");
      expect(found).toHaveLength(2);
      return found;
    });
    expect(text.dataset.kind).toBe("text");
    // Read as plain text: the heading's "#" is left out.
    await waitFor(() => expect(within(text).getByTestId("attachment-text").textContent).toBe("Plan\n\nShip the previews."));
    expect(pdf.dataset.kind).toBe("file");
    expect(within(pdf).getByTestId("attachment-name").textContent).toBe("spec.pdf");
    expect(within(pdf).getByTestId("attachment-meta").textContent).toBe("2 KB · PDF");
    expect(within(pdf).getByRole("button", { name: "Remove spec.pdf" })).toBeTruthy();
  });

  it("shows a picked image that goes as a file through the media server, and lets the grant go when it is removed", async () => {
    openDialog.mockResolvedValue(["/Users/me/Desktop/photo.heic"]);
    invoke.mockImplementation(async (command: string, args?: { paths?: string[]; root?: string; rel?: string; token?: string }) => {
      if (command === "inspect_attachments") return args!.paths!.map((path) => ({ path, name: path.split("/").pop()!, size: 4_200_000, mediaType: "image/heic" }));
      if (command === "open_media_file") return { token: "grant-1", url: "http://127.0.0.1:9/grant-1", mtimeMs: 1 };
      return undefined;
    });
    render(<TestComposer onSend={vi.fn()} />);
    await clickAttach();
    const tile = await screen.findByTestId("attachment-preview");
    expect(invoke).toHaveBeenCalledWith("open_media_file", { root: "/Users/me/Desktop", rel: "photo.heic" });
    expect(within(tile).getByRole("img", { name: "photo.heic" }).getAttribute("src")).toBe("http://127.0.0.1:9/grant-1");
    fireEvent.click(screen.getByRole("button", { name: "Remove photo.heic" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("close_media_file", { token: "grant-1" }));
  });
});

describe("the composer's model picker (PRO-397)", () => {
  const entry = (id: string, label: string) => ({ id, label, harness: "claude", efforts: ["low", "high"], defaultEffort: "high", acceptsImages: true, isDefault: false, upgrade: null, description: null });
  const onOpus: TabEntry = { ...tab, harness: "claude", model: "claude-opus-5-5", effort: "high" };
  const show = (props: Partial<Parameters<typeof Composer>[0]> = {}) =>
    render(<Composer tab={onOpus} busy={false} draft="" onDraftChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} {...props} />);
  const pickSonnet = async () => {
    mouseClick(screen.getByTestId("model-picker"));
    await screen.findByRole("menu");
    fireEvent.click(within(await openRow(/^Model/)).getByRole("menuitemradio", { name: "Sonnet 5.5", hidden: true }));
    await waitFor(() => expect(screen.queryByRole("menu", { hidden: true })).toBeNull());
  };

  beforeEach(() => {
    listed.models = [entry("claude-opus-5-5", "Opus 5.5"), entry("claude-sonnet-5-5", "Sonnet 5.5")];
  });
  afterEach(() => {
    listed.models = [];
  });

  it("surfaces +, Model on the left and Permissions dropdown, AI Editor, Mic, Send on the right while tucking secondary controls into the + popover", async () => {
    show({ files: { key: "repo", search: async () => [] }, contextUsed: 31_000, contextMax: 100_000 });
    const toolbar = document.querySelector("[data-composer-toolbar]")!;
    const order = [...toolbar.querySelectorAll("button")].map((button) => button.getAttribute("data-testid") ?? button.getAttribute("aria-label"));
    expect(order).toEqual(["composer-options-menu", "model-picker", "permission-mode", "composer-mic-button", "Send"]);
    expect(screen.queryByTestId("swarm-config-trigger")).toBeNull();
    expect(within(toolbar as HTMLElement).getByTestId("permission-mode-label").textContent).toBe("Auto");
    expect(screen.getByTestId("model-picker").textContent).toBe("Opus 5.5high");

    const popover = await openPlusMenu();
    expect(within(popover).queryByTestId("permission-mode")).toBeNull();
    expect(within(popover).getByText("31%").closest("button")?.getAttribute("aria-label")).toBe("Context 31% used");
    expect(within(popover).getByTestId("composer-overflow-attach")).toBeTruthy();
    expect(within(popover).getByTestId("composer-overflow-slash")).toBeTruthy();
    expect(within(popover).getByTestId("composer-overflow-mention")).toBeTruthy();
    fireEvent.click(within(popover).getByTestId("composer-plus-more"));
    expect(within(popover).getByTestId("composer-overflow-dictate")).toBeTruthy();
    expect(within(popover).getByTestId("composer-option-voice-mode")).toBeTruthy();
  });

  it("hides the swarm config button in both local and remote/cloud composers", () => {
    const localView = show({ allowSwarm: true, onSwarmCreated: vi.fn() });
    expect(screen.queryByTestId("swarm-config-trigger")).toBeNull();
    localView.unmount();

    show({ remote: true, modelsAreLocal: false, allowSwarm: true, onSwarmCreated: vi.fn() });
    expect(screen.queryByTestId("swarm-config-trigger")).toBeNull();
  });

  it("switches to Bypass and back via the unified permission mode dropdown", async () => {
    const { chooseMode } = await import("@/lib/dialogs");
    vi.mocked(chooseMode).mockImplementation((_harness, mode, apply) => apply(mode));
    const onSetMode = vi.fn();
    const { rerender } = show({ onSetMode, tab: { ...onOpus, permissionMode: "auto" } });

    const trigger = screen.getByTestId("permission-mode");
    expect(trigger.getAttribute("data-bypass-active")).toBe("false");
    expect(within(trigger).getByTestId("permission-mode-label").textContent).toBe("Auto");

    const menu = await openPermissionModes();
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: /^Full access/ }));
    expect(chooseMode).toHaveBeenCalledWith("claude", "bypassPermissions", onSetMode);
    expect(onSetMode).toHaveBeenLastCalledWith("bypassPermissions");

    rerender(
      <Composer
        tab={{ ...onOpus, permissionMode: "bypassPermissions" }}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={onSetMode}
      />,
    );
    expect(trigger.getAttribute("data-bypass-active")).toBe("true");
    expect(within(trigger).getByTestId("permission-mode-label").textContent).toBe("Full access");

    const menu2 = await openPermissionModes();
    fireEvent.click(within(menu2).getByRole("menuitemradio", { name: /^Auto/ }));
    expect(onSetMode).toHaveBeenLastCalledWith("auto");
    vi.mocked(chooseMode).mockReset();
  });

  it("disables the permission dropdown when mode is locked and reflects pending bypass switches", () => {
    const onSetMode = vi.fn();
    const { rerender } = show({
      onSetMode,
      tab: { ...onOpus, permissionMode: "manual", requestedPermissionMode: "bypassPermissions" },
    });
    const trigger = screen.getByTestId("permission-mode") as HTMLButtonElement;
    expect(trigger.getAttribute("data-bypass-active")).toBe("true");
    expect(within(trigger).getByTestId("permission-mode-label").textContent).toBe("Ask every time");
    expect(trigger.disabled).toBe(false);

    rerender(
      <Composer
        tab={{ ...onOpus, permissionMode: "manual" }}
        busy={false}
        draft=""
        onDraftChange={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onSetModel={vi.fn()}
        onSetEffort={vi.fn()}
        onSetMode={onSetMode}
        modeLockedReason="Started in the terminal"
      />,
    );
    expect(trigger.disabled).toBe(true);
    expect(trigger.getAttribute("title")).toBe("Started in the terminal");
  });

  it("opens slash commands from the + popover menu and uses a circular Send button", async () => {
    const onDraftChange = vi.fn();
    show({ draft: "", onDraftChange });
    const sendButton = screen.getByRole("button", { name: "Send" });
    expect(sendButton.className).toContain("rounded-full");
    await openPlusMenu();
    fireEvent.click(screen.getByTestId("composer-overflow-slash"));
    expect(onDraftChange).toHaveBeenCalledWith("/");
  });

  it("switches at once before the first turn", async () => {
    const onSetModel = vi.fn();
    show({ onSetModel });
    await pickSonnet();
    expect(onSetModel).toHaveBeenCalledWith("claude-sonnet-5-5");
    expect(screen.queryByTestId("model-switch-confirm")).toBeNull();
    expect(screen.queryByTestId("model-switch-notice")).toBeNull();
  });

  it("asks before a mid-chat switch, switches only on 'Switch model', and Undo goes back", async () => {
    const onSetModel = vi.fn();
    const view = show({ onSetModel, hasConversation: true });
    await pickSonnet();
    expect(onSetModel).not.toHaveBeenCalled();
    const card = screen.getByTestId("model-switch-confirm");
    expect(within(card).getByText("Mid-chat model change")).toBeTruthy();
    expect(card.textContent).toContain("Switching to Sonnet 5.5 mid-chat rebuilds the prompt cache.");
    fireEvent.click(within(card).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("model-switch-confirm")).toBeNull();
    expect(onSetModel).not.toHaveBeenCalled();

    await pickSonnet();
    fireEvent.click(within(screen.getByTestId("model-switch-confirm")).getByRole("button", { name: "Switch model" }));
    expect(onSetModel).toHaveBeenCalledExactlyOnceWith("claude-sonnet-5-5");
    expect(screen.queryByTestId("model-switch-confirm")).toBeNull();
    expect(screen.queryByTestId("model-switch-notice")).toBeNull();
    view.rerender(<Composer tab={{ ...onOpus, requestedModel: "claude-sonnet-5-5" }} busy hasConversation draft="" onDraftChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} onSetModel={onSetModel} onSetEffort={vi.fn()} onSetMode={vi.fn()} />);
    const notice = screen.getByTestId("model-switch-notice");
    expect(notice.textContent).toBe("Switch requested for Sonnet 5.5·Undo");
    fireEvent.click(within(notice).getByRole("button", { name: "Undo" }));
    expect(onSetModel).toHaveBeenLastCalledWith("claude-opus-5-5");
    expect(screen.queryByTestId("model-switch-notice")).toBeNull();
  });

  it("says the switch once, not again in the pending line, while the agent has not taken it", async () => {
    const view = show({ hasConversation: true, busy: true });
    await pickSonnet();
    fireEvent.click(screen.getByRole("button", { name: "Switch model" }));
    view.rerender(<Composer tab={{ ...onOpus, requestedModel: "claude-sonnet-5-5" }} busy hasConversation draft="" onDraftChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />);
    expect(screen.getByTestId("model-switch-notice").textContent).toContain("Switch requested for Sonnet 5.5");
    expect(screen.queryByTestId("composer-settings-pending")).toBeNull();
  });

  it("keeps the session's model on the button when the agent lists none, and says so beside the Model row", async () => {
    listed.models = [];
    // The agent has answered, with nothing.
    listed.loaded = true;
    const props = { tab: { ...tab, harness: "codex", model: "gpt-6.1-sol", effort: null }, busy: false, draft: "", onDraftChange: vi.fn(), onSend: vi.fn(), onStop: vi.fn(), onSetModel: vi.fn(), onSetEffort: vi.fn(), onSetMode: vi.fn() };
    render(<Composer {...props} agentHandoff={{ id: "claude", name: "Claude Code", run: vi.fn() }} />);
    const button = screen.getByTestId("model-picker");
    expect(button.textContent).toBe("GPT-6.1 Sol");
    mouseClick(button);
    const top = await screen.findByRole("menu");
    await waitFor(() => expect(within(top).getByTestId("model-picker-model-value").textContent).toBe("None found"));
    expect(within(top).getByTestId("model-picker-model-value").className).toContain("text-destructive");
    const card = await openRow(/^Model/);
    expect(within(card).getByText("No models from Codex")).toBeTruthy();
    expect(card.textContent).toContain("Its ChatGPT sign-in may have expired");
    expect(within(card).getAllByRole("menuitem", { hidden: true }).map((item) => item.textContent)).toEqual(["Open Settings → Agents", "Retry"]);
    expect(card.textContent).toContain("Claude Code models still work.");
    expect(button.textContent).toBe("GPT-6.1 Sol");
    listed.loaded = false;
  });

  it("surfaces shared TerminalX app commands alongside remote CLI commands and snippets while hiding omitted local-only commands", async () => {
    setPrefs({
      promptSnippets: [{ id: "snip-remote", name: "deploy-check", keyword: "deploy-check", text: "Verify deployment readiness" }],
    });
    const onSend = vi.fn();
    const onAppSlashCommand = vi.fn(async (cmd: string) => cmd === "plan");
    const remoteCommands = {
      key: "cloud:o:w|s-1|claude|all|live",
      known: () => ({
        commands: [
          { name: "compact", description: "CLI compact", source: "builtin" as const },
          { name: "review", description: "Review remote diff", source: "user" as const },
          { name: "ship", description: "Run ship skill", source: "skill" as const },
        ],
        note: null,
      }),
      load: vi.fn(async () => ({
        commands: [
          { name: "compact", description: "CLI compact", source: "builtin" as const },
          { name: "review", description: "Review remote diff", source: "user" as const },
          { name: "ship", description: "Run ship skill", source: "skill" as const },
        ],
        note: null,
      })),
    };

    function RemoteSlashComposer() {
      const [draft, setDraft] = useState("");
      return (
        <Composer
          tab={tab}
          remote
          modelsAreLocal={false}
          commands={remoteCommands}
          busy={false}
          draft={draft}
          onDraftChange={setDraft}
          onSend={onSend}
          onStop={vi.fn()}
          onSetModel={vi.fn()}
          onSetEffort={vi.fn()}
          onSetMode={vi.fn()}
          onAppSlashCommand={onAppSlashCommand}
          availableAppCommands={["clear", "restart", "plan", "compact"]}
        />
      );
    }

    render(<RemoteSlashComposer />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/", selectionStart: 1 } });

    const options = await screen.findAllByRole("option");
    const labels = options.map((opt) => opt.textContent ?? "");
    expect(labels.some((text) => text.includes("/clear"))).toBe(true);
    expect(labels.some((text) => text.includes("/restart"))).toBe(true);
    expect(labels.some((text) => text.includes("/plan"))).toBe(true);
    expect(labels.some((text) => text.includes("/compact"))).toBe(true);
    expect(labels.some((text) => text.includes("/deploy-check"))).toBe(true);
    expect(labels.some((text) => text.includes("/review"))).toBe(true);
    expect(labels.some((text) => text.includes("/ship"))).toBe(true);
    expect(labels.some((text) => text.includes("/add-dir"))).toBe(false);
    expect(labels.some((text) => text.includes("/fast"))).toBe(false);
    expect(labels.some((text) => text.includes("/swarm"))).toBe(false);

    // Executing /plan goes through onAppSlashCommand and clears the draft.
    fireEvent.change(box, { target: { value: "/plan", selectionStart: 5 } });
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onAppSlashCommand).toHaveBeenCalledWith("plan", ""));
    await waitFor(() => expect(box.value).toBe(""));
    expect(onSend).not.toHaveBeenCalled();

    // Executing /compact returns false from onAppSlashCommand and falls through to onSend.
    fireEvent.change(box, { target: { value: "/compact focus on auth", selectionStart: 22 } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("/compact focus on auth", []));
  });
});

describe("the command chip", () => {
  const list = { commands: [{ name: "review", description: "Review a pull request", source: "builtin" as const }], note: null };
  function ChipComposer({ onSend }: { onSend: (text: string) => void }) {
    const [draft, setDraft] = useState("");
    return <Composer tab={tab} commands={{ key: "chip", known: () => list, load: async () => list }} busy={false} draft={draft} onDraftChange={setDraft} onSend={onSend} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
  }

  it("shows a chip for a known leading command and sends the text unchanged", async () => {
    const onSend = vi.fn();
    render(<ChipComposer onSend={onSend} />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/review the open PR", selectionStart: 19 } });
    const chip = await screen.findByTestId("composer-command-chip");
    expect(chip.getAttribute("data-command-chip")).toBe("review");
    expect(chip.textContent).toBe("review");
    expect(box.value).toBe("/review the open PR");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Send" })));
    expect(onSend).toHaveBeenCalledWith("/review the open PR", []);
  });

  it("appears once a command is picked from the / menu", async () => {
    render(<ChipComposer onSend={vi.fn()} />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/rev", selectionStart: 4 } });
    fireEvent.mouseDown(await screen.findByRole("option", { name: /\/review/ }));
    await waitFor(() => expect(box.value).toBe("/review "));
    expect(screen.getByTestId("composer-command-chip").getAttribute("data-command-chip")).toBe("review");
  });

  it("marks the typed query in the / menu", async () => {
    render(<ChipComposer onSend={vi.fn()} />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/rev", selectionStart: 4 } });
    const option = await screen.findByRole("option", { name: /\/review/ });
    expect(option.querySelector("mark[data-picker-match]")?.textContent).toBe("rev");
  });

  it("is removed by Backspace right after it, leaving the rest of the text", async () => {
    render(<ChipComposer onSend={vi.fn()} />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/review the PR", selectionStart: 14 } });
    await screen.findByTestId("composer-command-chip");
    box.setSelectionRange(8, 8);
    fireEvent.keyDown(box, { key: "Backspace" });
    await waitFor(() => expect(box.value).toBe("the PR"));
    expect(screen.queryByTestId("composer-command-chip")).toBeNull();
  });

  it("shows the swarm's bee on a /swarm chip", async () => {
    function SwarmChipComposer() {
      const [draft, setDraft] = useState("");
      return <Composer tab={tab} allowSwarm commands={{ key: "chip", known: () => list, load: async () => list }} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
    }
    render(<SwarmChipComposer />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/swarm ship it", selectionStart: 14 } });
    const chip = await screen.findByTestId("composer-command-chip");
    expect(chip.getAttribute("data-command-chip")).toBe("swarm");
    expect(chip.querySelector("[data-testid='slash-icon-swarm-bee']")).not.toBeNull();
  });

  it("is not shown for an unknown command or a name still being typed", async () => {
    render(<ChipComposer onSend={vi.fn()} />);
    const box = screen.getByRole("textbox") as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: "/nope later", selectionStart: 11 } });
    fireEvent.change(box, { target: { value: "/review", selectionStart: 7 } });
    await act(async () => {});
    expect(screen.queryByTestId("composer-command-chip")).toBeNull();
  });
});

describe("chat-only chips", () => {
  // A border or ring drawn at rest; focus-visible and other state variants stay allowed.
  const restingOutline = (el: Element) =>
    [el, ...el.querySelectorAll("*")].flatMap((node) => [...node.classList]).filter((cls) => /^(border|ring)(-|$)/.test(cls));

  it("draws the command chip without a border or ring", async () => {
    const list = { commands: [{ name: "review", description: "Review a pull request", source: "builtin" as const }], note: null };
    function ChipComposer() {
      const [draft, setDraft] = useState("");
      return <Composer tab={tab} commands={{ key: "chip-outline", known: () => list, load: async () => list }} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
    }
    render(<ChipComposer />);
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "/review the open PR", selectionStart: 19 } });
    const chip = await screen.findByTestId("composer-command-chip");
    expect(chip.querySelector("svg")).toBeTruthy();
    expect(restingOutline(chip)).toEqual([]);
  });

  it("draws a pasted-snippet chip without a border or ring", async () => {
    const pasteTab = { ...tab, id: "paste-chip-outline" };
    const { createPasteSnippetChip } = await import("@/lib/composerChips");
    const { saveSessionDraftSnapshot } = await import("@/lib/composerDrafts");
    const snippet = createPasteSnippetChip(Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n"));
    saveSessionDraftSnapshot(pasteTab.id, "", [snippet]);
    render(<Composer tab={pasteTab} busy={false} draft="" onDraftChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />);
    const chip = await screen.findByTestId(`paste-chip-${snippet.id}`);
    expect(restingOutline(chip)).toEqual([]);
    saveSessionDraftSnapshot(pasteTab.id, "", []);
  });

  it("draws a linked-folder chip without a border or ring", () => {
    render(<Composer tab={tab} busy={false} draft="" onDraftChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} linkedDirs={["~/code/other"]} onRemoveLinkedDir={vi.fn()} />);
    const chip = screen.getByTestId("linked-dir-chip");
    expect(chip.textContent).toContain("Linked ~/code/other");
    expect(restingOutline(chip)).toEqual([]);
  });
});

describe("composer textarea scrollbar gating", () => {
  it("keeps overflowY hidden while content fits within MAX_HEIGHT and switches to auto only when overflowing", () => {
    let measuredScrollHeight = 31;
    const scrollHeightDesc = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "scrollHeight");
    Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", {
      configurable: true,
      get: () => measuredScrollHeight,
    });
    try {
      const { rerender } = render(
        <Composer tab={tab} busy={false} draft="short line" onDraftChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />,
      );
      const box = screen.getByRole("textbox") as HTMLTextAreaElement;
      expect(box.style.height).toBe("31px");
      expect(box.style.overflowY).toBe("hidden");

      measuredScrollHeight = 320;
      rerender(
        <Composer tab={tab} busy={false} draft={"line\n".repeat(15)} onDraftChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />,
      );
      expect(box.style.height).toBe("240px");
      expect(box.style.overflowY).toBe("auto");

      measuredScrollHeight = 54;
      rerender(
        <Composer tab={tab} busy={false} draft={"line 1\nline 2"} onDraftChange={vi.fn()} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />,
      );
      expect(box.style.height).toBe("54px");
      expect(box.style.overflowY).toBe("hidden");
    } finally {
      if (scrollHeightDesc) Object.defineProperty(HTMLTextAreaElement.prototype, "scrollHeight", scrollHeightDesc);
      else delete (HTMLTextAreaElement.prototype as unknown as Record<string, unknown>).scrollHeight;
    }
  });

  it("blocks remote cloud messages over 48 KB and offers to attach the text as a file (S12)", async () => {
    const onSend = vi.fn();
    function RemoteHost() {
      const [draft, setDraft] = useState("a".repeat(60 * 1024));
      return (
        <Composer
          tab={tab}
          remote
          modelsAreLocal={false}
          attachFiles
          busy={false}
          draft={draft}
          onDraftChange={setDraft}
          onSend={onSend}
          onStop={vi.fn()}
          onSetModel={vi.fn()}
          onSetEffort={vi.fn()}
          onSetMode={vi.fn()}
        />
      );
    }
    render(<RemoteHost />);
    fireEvent.click(screen.getByRole("button", { name: /Send/i }));
    expect(onSend).not.toHaveBeenCalled();

    const notice = await screen.findByTestId("composer-oversized-notice");
    expect(notice.textContent).toMatch(/too long|48 KB/i);
    fireEvent.click(within(notice).getByRole("button", { name: /Attach as file/i }));

    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe(""));
    expect(screen.queryByTestId("composer-oversized-notice")).toBeNull();
    expect(screen.getByText(/message\.txt/i)).toBeTruthy();
  });
});

describe("a paste or a stash the window cannot keep", () => {
  const drafts = () => import("@/lib/composerDrafts");
  function Field({ id }: { id: string }) {
    const [draft, setDraft] = useState("");
    return <Composer tab={{ ...tab, id }} busy={false} draft={draft} onDraftChange={setDraft} onSend={vi.fn()} onStop={vi.fn()} onSetModel={vi.fn()} onSetEffort={vi.fn()} onSetMode={vi.fn()} />;
  }
  const said = () => screen.queryByTestId("composer-draft-unkept")?.textContent ?? null;
  const type = (value: string) => fireEvent.change(screen.getByRole("textbox"), { target: { value } });
  const stash = () => fireEvent.keyDown(screen.getByRole("textbox"), { key: "s", ctrlKey: true });
  afterEach(async () => { vi.restoreAllMocks(); (await drafts()).resetComposerDraftsForTest(); });

  it("says so while the pasted text cannot be written, and no longer once it can", async () => {
    const store = await drafts();
    const { createPasteSnippetChip } = await import("@/lib/composerChips");
    store.saveSessionDraftSnapshot("tab-full", "", [createPasteSnippetChip("line\n".repeat(40))]);
    render(<Field id="tab-full" />);
    expect(said()).toBeNull();
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new DOMException("full", "QuotaExceededError"); });
    type("look at this");
    await waitFor(() => expect(said()).toBe("The pasted text can't be kept after TerminalX closes: its storage is full."));
    stash();
    expect(said()).toBe("Couldn't stash this draft: its storage is full.");
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("look at this");
    full.mockRestore();
    type("look at this again");
    await waitFor(() => expect(said()).toBeNull());
  });

  it("says how many are stashed already when no more fit, until the draft changes", async () => {
    const store = await drafts();
    for (let i = 0; i < store.MAX_STASHES_PER_SESSION; i++) store.stashSessionDraft("tab-many", `Draft ${i}`);
    render(<Field id="tab-many" />);
    type("one more");
    stash();
    expect(said()).toBe("Couldn't stash this draft: there are 25 in this chat already.");
    type("one more thing");
    expect(said()).toBeNull();
    cleanup();
    for (let i = 0; i < 75; i++) store.stashSessionDraft(`tab-other-${i % 5}`, `Draft ${i}`);
    render(<Field id="tab-few" />);
    type("and here");
    stash();
    expect(said()).toBe("Couldn't stash this draft: there are 100 in all chats already.");
  });
});
