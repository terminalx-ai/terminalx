import "@testing-library/dom";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
import type { Project } from "@/types/session";

type ProgressHandler = (event: { payload: { id: string; stage: string; percent: number | null } }) => void;

const { invoke, listen, unlisten, openDialog, prefs, setPrefs, sessions } = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
  unlisten: vi.fn(),
  openDialog: vi.fn(),
  prefs: { projectsDir: null as string | null },
  setPrefs: vi.fn(),
  sessions: { addProject: vi.fn(), startSessionIn: vi.fn() },
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openDialog }));
vi.mock("@/lib/prefs", () => ({ setPrefs, usePrefs: () => prefs }));
vi.mock("@/lib/sessions", () => sessions);

const { ProjectStartDialogHost } = await import("./ProjectStartDialogs");
const { isMac } = await import("@/lib/shortcuts");
/** The platform's Cmd+Enter (Ctrl+Enter off macOS). */
const modEnter = { key: "Enter", ...(isMac ? { metaKey: true } : { ctrlKey: true }) };
const { openProjectStart } = await import("@/lib/projectStart");

const repositories = [
  { nameWithOwner: "acme/widgets", description: "Widget factory", isPrivate: true, pushedAt: null },
  { nameWithOwner: "acme/gadgets", description: null, isPrivate: false, pushedAt: null },
];

/** The clone the backend is running, for a test to finish, fail or report on. */
let clone: { id: string; source: string; parent: string; resolve: (value: unknown) => void; reject: (cause: unknown) => void } | null = null;
let gh: unknown = { status: "ready", repositories, truncated: false };
let created: (args: { parent: string; name: string; template: string }) => Promise<string>;
const BUILT_IN_TEMPLATES = [
  { id: "empty", name: "Empty", description: "A README, a .gitignore and nothing else", builtIn: true },
  { id: "vite-react", name: "Vite + React", description: "TypeScript, Tailwind and Vitest", builtIn: true },
  { id: "agent-starter", name: "Agent starter", description: "CLAUDE.md, AGENTS.md, setup and test scripts", builtIn: true },
];
let templates: unknown[] = BUILT_IN_TEMPLATES;
const canceled: string[] = [];

function progress(stage: string, percent: number | null, id = clone!.id) {
  const handler = listen.mock.calls.at(-1)![1] as ProgressHandler;
  act(() => handler({ payload: { id, stage, percent } }));
}

function open(kind: "local" | "github" | "quick") {
  render(<ProjectStartDialogHost />);
  act(() => openProjectStart(kind));
}

beforeEach(() => {
  vi.clearAllMocks();
  clone = null;
  canceled.length = 0;
  gh = { status: "ready", repositories, truncated: false };
  prefs.projectsDir = null;
  created = async ({ parent, name }) => `${parent}/${name}`;
  templates = BUILT_IN_TEMPLATES;
  listen.mockResolvedValue(unlisten);
  sessions.addProject.mockImplementation(async (path: string) => ({ path, name: path.split("/").pop() }) as Project);
  invoke.mockImplementation(async (command: string, args: Record<string, string>) => {
    if (command === "github_repositories") return gh;
    if (command === "project_start_defaults") return { projectsDir: args.parent ?? "/home/me/Projects", suggestedName: args.parent === "/elsewhere" ? "my-project-2" : "my-project" };
    if (command === "project_clone") {
      return new Promise((resolve, reject) => {
        clone = { id: args.id, source: args.source, parent: args.parent, resolve, reject };
      });
    }
    if (command === "project_clone_cancel") {
      canceled.push(args.id);
      return undefined;
    }
    if (command === "project_create") return created(args as { parent: string; name: string; template: string });
    if (command === "project_templates") return templates;
    throw new Error(`unexpected command ${command}`);
  });
});

afterEach(() => {
  cleanup();
  act(() => openProjectStart(null));
});

const cloneButton = () => screen.getByRole("button", { name: "Clone" }) as HTMLButtonElement;

async function startClone(repository = "acme/widgets") {
  open("github");
  fireEvent.click(await screen.findByRole("option", { name: new RegExp(repository) }));
  await waitFor(() => expect(cloneButton().disabled).toBe(false));
  fireEvent.click(cloneButton());
  await waitFor(() => expect(clone).not.toBeNull());
}

describe("Open GitHub project", () => {
  it("lists the reader's repositories from the backend and narrows them as they type", async () => {
    open("github");

    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual(["acme/widgets", "acme/gadgets"]);
    expect(screen.getByLabelText("Private")).toBeTruthy();
    expect(cloneButton().disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Repository"), { target: { value: "factory" } });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["acme/widgets"]);

    fireEvent.change(screen.getByLabelText("Repository"), { target: { value: "nothing-like-it" } });
    expect(screen.queryAllByRole("option")).toEqual([]);
    expect(screen.getByText(/No repository matches/)).toBeTruthy();
  });

  it("clones the picked repository into the suggested folder and opens it", async () => {
    await startClone();

    expect(clone).toMatchObject({ source: "acme/widgets", parent: "/home/me/Projects" });
    expect(screen.getByTestId("start-destination").textContent).toBe("/home/me/Projects/widgets");
    await act(async () => clone!.resolve({ path: "/home/me/Projects/widgets", existing: false }));

    await waitFor(() => expect(sessions.startSessionIn).toHaveBeenCalledWith("/home/me/Projects/widgets", null));
    expect(sessions.addProject).toHaveBeenCalledWith("/home/me/Projects/widgets");
    // The folder is remembered for the next project.
    expect(setPrefs).toHaveBeenCalledWith({ projectsDir: "/home/me/Projects" });
    expect(screen.queryByTestId("start-github-dialog")).toBeNull();
    expect(unlisten).toHaveBeenCalled();
  });

  it("shows the clone's progress, and only its own", async () => {
    await startClone();

    const bar = screen.getByRole("progressbar", { name: "Clone progress" });
    expect(bar.getAttribute("aria-valuetext")).toBe("Connecting");

    progress("Receiving objects", 45);
    expect(bar.getAttribute("aria-valuenow")).toBe("45");
    expect(screen.getByTestId("start-clone-progress").textContent).toContain("Receiving objects");

    progress("Resolving deltas", 99, "some-other-clone");
    expect(bar.getAttribute("aria-valuenow")).toBe("45");
  });

  it("cancels a running clone and attaches nothing", async () => {
    await startClone();

    fireEvent.click(screen.getByRole("button", { name: "Cancel clone" }));
    expect(canceled).toEqual([clone!.id]);
    await act(async () => clone!.reject({ code: "canceled", message: "The clone was canceled." }));

    expect(await screen.findByText(/Clone canceled/)).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(sessions.addProject).not.toHaveBeenCalled();
    expect(cloneButton().disabled).toBe(false);
  });

  it("stops the clone when the dialog is closed over it", async () => {
    await startClone();
    const id = clone!.id;

    act(() => openProjectStart(null));

    expect(canceled).toEqual([id]);
    expect(sessions.addProject).not.toHaveBeenCalled();
  });

  it("attaches nothing when a clone finishes after its dialog was closed", async () => {
    await startClone();
    const running = clone!;

    act(() => openProjectStart(null));
    await act(async () => running.resolve({ path: "/home/me/Projects/widgets", existing: false }));

    expect(sessions.addProject).not.toHaveBeenCalled();
    expect(sessions.startSessionIn).not.toHaveBeenCalled();
  });

  it("keeps the choice as it was while offering an existing clone", async () => {
    await startClone();
    await act(async () => clone!.resolve({ path: "/home/me/Projects/widgets", existing: true }));
    await screen.findByTestId("start-already-cloned");

    expect((screen.getByLabelText("Repository") as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Change folder" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect((screen.getByLabelText("Repository") as HTMLInputElement).disabled).toBe(false);
  });

  it.each([
    ["access-denied", "Git could not access acme/widgets. Check that it exists and that you have access to it.\nremote: Repository not found."],
    ["network", "Could not reach the server for acme/widgets. Check your connection and try again."],
    ["destination-exists", "/home/me/Projects/widgets already exists and is not empty. Choose another folder."],
    ["timed-out", "The transfer stalled and was stopped."],
  ])("reports a %s failure with its own message and a way to retry", async (code, message) => {
    await startClone();
    const first = clone!.id;
    await act(async () => clone!.reject({ code, message }));

    const alert = await screen.findByRole("alert");
    expect(alert.getAttribute("data-failure")).toBe(code);
    expect(alert.textContent).toContain(message.split("\n")[0]);
    expect(sessions.addProject).not.toHaveBeenCalled();
    expect(sessions.startSessionIn).not.toHaveBeenCalled();

    clone = null;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(clone).not.toBeNull());
    expect(clone!.id).not.toBe(first);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("offers to open a repository that is already cloned there", async () => {
    await startClone();
    await act(async () => clone!.resolve({ path: "/home/me/Projects/widgets", existing: true }));

    expect((await screen.findByTestId("start-already-cloned")).textContent).toContain("/home/me/Projects/widgets");
    expect(sessions.addProject).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Open it" }));
    await waitFor(() => expect(sessions.startSessionIn).toHaveBeenCalledWith("/home/me/Projects/widgets", null));
  });

  it("clones a pasted address, which takes back a picked repository", async () => {
    open("github");
    fireEvent.click(await screen.findByRole("option", { name: /acme\/gadgets/ }));
    const field = screen.getByLabelText("Repository");

    fireEvent.change(field, { target: { value: " git@gitlab.com:group/tool.git " } });
    expect(screen.getByTestId("start-destination").textContent).toBe("/home/me/Projects/tool");
    expect(screen.getAllByRole("option").map((option) => [option.textContent, option.getAttribute("aria-selected")])).toEqual([["Clone git@gitlab.com:group/tool.git", "true"]]);
    fireEvent.keyDown(field, { key: "Enter" });

    await waitFor(() => expect(clone).not.toBeNull());
    expect(clone!.source).toBe("git@gitlab.com:group/tool.git");
  });

  it("offers an address as it stands also while it narrows the list to other repositories", async () => {
    open("github");
    const search = await screen.findByLabelText("Repository");

    // A word that matches nothing is only a search.
    fireEvent.change(search, { target: { value: "nothing-like-it" } });
    expect(cloneButton().disabled).toBe(true);

    fireEvent.change(search, { target: { value: "https://github.com/else/tool.git" } });
    expect(screen.getByRole("option", { name: "Clone https://github.com/else/tool.git" })).toBeTruthy();
    expect(screen.getByTestId("start-destination").textContent).toBe("/home/me/Projects/tool");
    // Part of a listed name, and a repository of its own.
    fireEvent.change(search, { target: { value: "acme/widget" } });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["Clone acme/widget", "acme/widgets"]);
    fireEvent.keyDown(search, { key: "Enter" });

    await waitFor(() => expect(clone?.source).toBe("acme/widget"));
  });

  it.each([
    ["missing", /not installed/],
    ["signed-out", /not signed in/],
  ])("explains a %s gh and still clones from a URL", async (status, title) => {
    gh = { status };
    open("github");

    const note = await screen.findByTestId("start-gh-unavailable");
    expect(note.getAttribute("data-gh")).toBe(status);
    expect(note.textContent).toMatch(title);
    expect(note.textContent).toContain("Git sign-in already on this computer");
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.change(screen.getByLabelText("Repository"), { target: { value: "acme/widgets" } });
    await waitFor(() => expect(cloneButton().disabled).toBe(false));
    fireEvent.click(cloneButton());
    await waitFor(() => expect(clone?.source).toBe("acme/widgets"));
  });

  it("lists the repositories once gh has been signed in and checked again", async () => {
    gh = { status: "signed-out" };
    open("github");
    await screen.findByTestId("start-gh-unavailable");

    gh = { status: "ready", repositories, truncated: true };
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));

    expect(await screen.findByRole("option", { name: /acme\/widgets/ })).toBeTruthy();
    expect(screen.getByText(/most recently pushed/)).toBeTruthy();
  });

  it("clones where the reader chooses, starting from the folder used last", async () => {
    prefs.projectsDir = "/work";
    openDialog.mockResolvedValue("/elsewhere");
    open("github");
    fireEvent.click(await screen.findByRole("option", { name: /acme\/widgets/ }));
    expect(screen.getByTestId("start-destination").textContent).toBe("/work/widgets");

    fireEvent.click(screen.getByRole("button", { name: "Change folder" }));
    await waitFor(() => expect(screen.getByTestId("start-destination").textContent).toBe("/elsewhere/widgets"));
    expect(openDialog).toHaveBeenCalledWith(expect.objectContaining({ directory: true, defaultPath: "/work" }));

    fireEvent.click(cloneButton());
    await waitFor(() => expect(clone?.parent).toBe("/elsewhere"));
  });
});

describe("Create a project (Quick start)", () => {
  const nameField = () => screen.getByLabelText("Project name") as HTMLInputElement;
  const createButton = () => screen.getByRole("button", { name: /^Create/ }) as HTMLButtonElement;
  const templateCard = (name: string) => screen.getByRole("radio", { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) }) as HTMLButtonElement;
  const sessionBox = () => screen.getByRole("checkbox", { name: "Open a new session in it when it's ready" }) as HTMLInputElement;
  const ready = async () => {
    await waitFor(() => expect(nameField().value).toBe("my-project"));
    await screen.findByRole("radiogroup", { name: "Template" });
  };

  it("shows the fields, the three built-in templates, the git note and the session checkbox", async () => {
    open("quick");
    await ready();
    expect(screen.getByRole("heading", { name: "Add a project" })).toBeTruthy();
    expect(screen.getByText("A new folder with its own Git repository, ready for a first session.")).toBeTruthy();
    expect(screen.getByTestId("start-destination").textContent).toBe("/home/me/Projects/my-project");
    expect(screen.getByRole("button", { name: "Change folder" })).toBeTruthy();

    const radios = within(screen.getByRole("radiogroup", { name: "Template" })).getAllByRole("radio");
    expect(radios.map((radio) => radio.getAttribute("data-template"))).toEqual(["empty", "vite-react", "agent-starter"]);
    // Empty is chosen until the reader picks another.
    expect(radios.map((radio) => radio.getAttribute("aria-checked"))).toEqual(["true", "false", "false"]);
    expect(templateCard("Empty").textContent).toContain("A README, a .gitignore and nothing else");
    expect(templateCard("Vite + React").textContent).toContain("TypeScript, Tailwind and Vitest");
    expect(templateCard("Agent starter").textContent).toContain("CLAUDE.md, AGENTS.md, setup and test scripts");

    expect(screen.getByRole("note").textContent).toBe("It starts on main with a first commit. The first time you push, TerminalX offers to make a private GitHub repository for it.");
    expect(sessionBox().checked).toBe(true);
    expect(sessionBox().className).toContain("appearance-none");
    expect(screen.getByRole("button", { name: "Add your own templates in Settings" })).toBeTruthy();
  });

  it("creates the project from the chosen template and opens a new session in it", async () => {
    open("quick");
    await ready();

    fireEvent.click(templateCard("Vite + React"));
    expect(templateCard("Vite + React").getAttribute("aria-checked")).toBe("true");
    expect(templateCard("Empty").getAttribute("aria-checked")).toBe("false");
    fireEvent.click(createButton());

    // A real project is attached, and the session view opens in it: never a project-less session.
    await waitFor(() => expect(sessions.startSessionIn).toHaveBeenCalledWith("/home/me/Projects/my-project", null));
    expect(invoke).toHaveBeenCalledWith("project_create", { parent: "/home/me/Projects", name: "my-project", template: "vite-react" });
    expect(sessions.addProject).toHaveBeenCalledWith("/home/me/Projects/my-project");
    expect(setPrefs).toHaveBeenCalledWith({ projectsDir: "/home/me/Projects" });
    expect(screen.queryByTestId("start-quick-dialog")).toBeNull();
  });

  it("with the checkbox off, adds the project without opening a new-session view", async () => {
    open("quick");
    await ready();

    fireEvent.click(sessionBox());
    expect(sessionBox().checked).toBe(false);
    fireEvent.click(createButton());

    await waitFor(() => expect(sessions.addProject).toHaveBeenCalledWith("/home/me/Projects/my-project"));
    expect(invoke).toHaveBeenCalledWith("project_create", { parent: "/home/me/Projects", name: "my-project", template: "empty" });
    await waitFor(() => expect(screen.queryByTestId("start-quick-dialog")).toBeNull());
    expect(sessions.startSessionIn).not.toHaveBeenCalled();
  });

  it("creates with Cmd+Enter from anywhere in the dialog", async () => {
    open("quick");
    await ready();
    fireEvent.click(templateCard("Agent starter"));
    fireEvent.keyDown(templateCard("Agent starter"), modEnter);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("project_create", { parent: "/home/me/Projects", name: "my-project", template: "agent-starter" }));
  });

  it("offers a template added in Settings, and a template whose folder is gone cannot be picked", async () => {
    templates = [
      ...BUILT_IN_TEMPLATES,
      { id: "user:1", name: "house-style", description: "/home/me/templates/house-style", builtIn: false, path: "/home/me/templates/house-style" },
      { id: "user:2", name: "old", description: "/home/me/old", builtIn: false, path: "/home/me/old", problem: "/home/me/old is no longer there." },
    ];
    open("quick");
    await ready();

    expect(templateCard("old").disabled).toBe(true);
    expect(templateCard("old").textContent).toContain("is no longer there");
    fireEvent.click(templateCard("house-style"));
    fireEvent.click(createButton());
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("project_create", { parent: "/home/me/Projects", name: "my-project", template: "user:1" }));
  });

  it("opens Settings → Projects from the link and closes the dialog", async () => {
    const { onTemplateSettingsRequest } = await import("@/lib/projectStart");
    const opened = vi.fn();
    const stop = onTemplateSettingsRequest(opened);
    open("quick");
    await ready();
    fireEvent.click(screen.getByRole("button", { name: "Add your own templates in Settings" }));
    expect(opened).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("start-quick-dialog")).toBeNull();
    stop();
  });

  it("uses the name and the folder the reader chose", async () => {
    openDialog.mockResolvedValue("/elsewhere");
    open("quick");
    await ready();

    // Until a name is typed, the suggestion follows the folder.
    fireEvent.click(screen.getByRole("button", { name: "Change folder" }));
    await waitFor(() => expect(nameField().value).toBe("my-project-2"));
    expect(screen.getByTestId("start-destination").textContent).toBe("/elsewhere/my-project-2");

    fireEvent.change(nameField(), { target: { value: "first-idea" } });
    expect(screen.getByTestId("start-destination").textContent).toBe("/elsewhere/first-idea");
    fireEvent.keyDown(nameField(), { key: "Enter" });

    await waitFor(() => expect(invoke).toHaveBeenCalledWith("project_create", { parent: "/elsewhere", name: "first-idea", template: "empty" }));
  });

  it("reports a folder that is already taken and attaches nothing", async () => {
    created = async () => {
      throw { code: "destination-exists", message: "/home/me/Projects/my-project already exists. Choose another name." };
    };
    open("quick");
    await ready();

    fireEvent.click(createButton());

    const alert = await screen.findByRole("alert");
    expect(alert.getAttribute("data-failure")).toBe("destination-exists");
    expect(alert.textContent).toContain("already exists");
    expect(sessions.addProject).not.toHaveBeenCalled();
    expect(screen.getByTestId("start-quick-dialog")).toBeTruthy();

    // A second try with another name goes through.
    created = async ({ parent, name }) => `${parent}/${name}`;
    fireEvent.change(nameField(), { target: { value: "second-idea" } });
    fireEvent.click(createButton());
    await waitFor(() => expect(sessions.startSessionIn).toHaveBeenCalledWith("/home/me/Projects/second-idea", null));
  });

  it("turns to another way in without closing: a folder that is here is added by its path", async () => {
    open("quick");
    await ready();
    fireEvent.click(screen.getByRole("radio", { name: "Open a folder" }));
    fireEvent.change(await screen.findByLabelText("Folder"), { target: { value: " /code/shop " } });
    fireEvent.click(screen.getByRole("button", { name: "Open" }));
    await waitFor(() => expect(sessions.addProject).toHaveBeenCalledWith("/code/shop"));
    await waitFor(() => expect(screen.queryByTestId("start-local-dialog")).toBeNull());
  });

  it("stays open when the folder picker is left without a choice", async () => {
    openDialog.mockResolvedValue(null);
    open("local");
    fireEvent.click(await screen.findByRole("button", { name: "Choose…" }));
    await waitFor(() => expect(openDialog).toHaveBeenCalled());
    expect(screen.getByTestId("start-local-dialog")).toBeTruthy();
    expect(sessions.addProject).not.toHaveBeenCalled();
  });

  it("reports a bad name", async () => {
    created = async () => {
      throw { code: "invalid-name", message: "Enter a folder name for the project, without slashes." };
    };
    open("quick");
    await ready();
    fireEvent.change(nameField(), { target: { value: "a/b" } });
    fireEvent.click(createButton());
    const alert = await screen.findByRole("alert");
    expect(alert.getAttribute("data-failure")).toBe("invalid-name");
    expect(alert.textContent).toBe("Enter a folder name for the project, without slashes.");
  });

  it("does not create a project without a name", async () => {
    open("quick");
    await ready();

    fireEvent.change(nameField(), { target: { value: "   " } });

    expect(createButton().disabled).toBe(true);
    fireEvent.keyDown(nameField(), { key: "Enter" });
    fireEvent.keyDown(nameField(), modEnter);
    expect(invoke).not.toHaveBeenCalledWith("project_create", expect.anything());
  });

  it("cancels with Esc and creates nothing", async () => {
    open("quick");
    await ready();
    fireEvent.keyDown(nameField(), { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("start-quick-dialog")).toBeNull());
    expect(invoke).not.toHaveBeenCalledWith("project_create", expect.anything());
  });
});

describe("the Project added notice", () => {
  it("is cleared when another project-start dialog opens, so it never covers the dialog", async () => {
    const { announceProjectAdded, useProjectAdded } = await import("@/lib/projectAdded");
    const { renderHook } = await import("@testing-library/react");
    act(() => announceProjectAdded({ path: "/repos/a", name: "a" }));
    const { result } = renderHook(() => useProjectAdded());
    expect(result.current).not.toBeNull();
    open("quick");
    await waitFor(() => expect(result.current).toBeNull());
  });
});
