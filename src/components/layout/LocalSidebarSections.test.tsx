import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { SessionEntry } from "@/types/session";
import type { LocalSection, LocalSectionState } from "@/lib/localSections";
import type { SidebarOrder } from "@/lib/sidebarOrder";

const mocks = vi.hoisted(() => ({ invoke: vi.fn(), copyText: vi.fn(), listeners: new Map<string, (event: { payload: unknown }) => void>() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async (name, cb) => { mocks.listeners.set(name, cb); return () => {}; }) }));
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: React.ReactNode }) => children,
  WithTooltip: ({ children }: { children: React.ReactNode }) => children,
  Tooltip: ({ children }: { children: React.ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: React.ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
vi.mock("@/lib/clipboard", () => ({ copyText: mocks.copyText }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ ask: vi.fn(), open: vi.fn() }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn() }));
vi.mock("./AppShell", () => ({ TITLEBAR_INSET: 78 }));
vi.mock("@/components/account/AccountSidebarEntry", () => ({ AccountSidebarEntry: () => null }));
vi.mock("@/lib/automations", () => ({ getAutomationStore: () => ({ automations: [], runs: {}, loaded: true }), loadAutomationRuns: vi.fn(async () => {}), subscribeAutomationStore: () => () => {}, useAutomationStore: () => ({ automations: [] }) }));

const { ProjectRail } = await import("./ProjectRail");
const { LocalSectionDialogs } = await import("@/components/session/LocalSectionDialogs");
const { CommandPalette } = await import("@/components/command/CommandPalette");
const local = await import("@/lib/localSections");
const experimentalSettings = await import("@/lib/experimentalSettings");
const store = await import("@/lib/sessions");
const prefs = await import("@/lib/prefs");
const filter = await import("@/lib/sidebarFilter");
const sidebarOrder = await import("@/lib/sidebarOrder");

const session = (id: string, projectPath: string, extra: Partial<SessionEntry> = {}): SessionEntry => ({ id, projectPath, cwd: projectPath, title: `Session ${id}`, created: "2026-11-01T00:00:00Z", modified: "2026-11-01T00:00:00Z", archived: false, pinned: false, worktreeRemoved: false, activeTab: `${id}-tab`, tabs: [{ id: `${id}-tab`, harness: "claude", model: "", permissionMode: "manual", status: "idle", created: "", modified: "" }], ...extra });
let saved: LocalSectionState;
let nextSections: LocalSection[];
let entries: SessionEntry[];
let savedOrder: SidebarOrder;
const section = (id: string, sessions: string[] = [], name = id): LocalSection => ({ id, name, sessions });

beforeEach(async () => {
  entries = [session("one", "/web"), session("two", "/api"), session("old", "/web", { archived: true })];
  saved = { revision: local.getLocalSections().revision + 1, sections: [] };
  nextSections = [];
  savedOrder = { custom: false, sessions: ["one", "two", "old"], projects: [], revision: sidebarOrder.getSidebarOrder().revision + 1 };
  mocks.invoke.mockReset().mockImplementation(async (command: string, args) => {
    if (command === "sidebar_order") return savedOrder;
    if (command === "set_sidebar_order") {
      savedOrder = { ...savedOrder, ...args.patch, sessions: args.patch.sessions ? sidebarOrder.mergeSidebarOrder(savedOrder.sessions, args.patch.sessions) : savedOrder.sessions, revision: savedOrder.revision + 1 };
      return savedOrder;
    }
    if (command === "local_sections") return saved;
    if (command === "edit_local_section") { saved = { revision: saved.revision + 1, sections: nextSections }; return saved; }
    if (command === "list_projects") return { projects: [{ path: "/web", name: "Web", kind: "git" }, { path: "/api", name: "API", kind: "git" }], lastSelected: null };
    if (command === "list_sessions") return entries;
    if (["list_harnesses", "list_workspaces", "session_summaries"].includes(command)) return [];
    if (command === "chats_dir") return "/Chats";
    return null;
  });
  prefs.setPrefs({ sidebarLayout: "simple", sidebarSections: {}, sidebarProject: null, sidebarSort: "updated", branchSessions: "sidebar" });
  filter.setSidebarFilter("all");
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
  await act(async () => {
    experimentalSettings.resetExperimentalSettingsForTests();
    local.dismissAgentSidebarEdit();
    await store.bootSessions(); await store.refreshEverything(); await local.bootLocalSections(); await local.refreshLocalSections(); await sidebarOrder.bootSidebarOrder(); mocks.listeners.get("sidebar_order_changed")?.({ payload: savedOrder }); local.closeSectionDialog(); store.setShowArchived(false); store.openHome();
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const mount = () => render(<TooltipProvider><ProjectRail onHide={() => {}} onOpenSettings={() => {}} onOpenAccount={() => {}} onOpenHome={() => {}} onNewSession={() => {}} onOpenIssues={() => {}} onOpenAgents={() => {}} onOpenAutomations={() => {}} onOpenSkills={() => {}} onSearch={() => {}} /><LocalSectionDialogs /></TooltipProvider>);
async function seed(sections: LocalSection[]) { saved = { revision: saved.revision + 1, sections }; await act(() => local.refreshLocalSections()); }
async function menu(name: string, action: string) { fireEvent.click(screen.getByRole("button", { name: `Menu for section ${name}` })); fireEvent.click(await screen.findByRole("menuitem", { name: action })); }
async function submit(name: string) { fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name })); await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull()); }

describe("personal local sections", () => {
  it.each(["simple", "list", "status"] as const)("keeps custom order and keyboard dragging inside sections in %s layout", async (sidebarLayout) => {
    prefs.setPrefs({ sidebarLayout, animations: false });
    await seed([section("Release", ["one", "two"])]);
    mount();
    const region = () => screen.getByRole("region", { name: "Release section" });
    const rows = () => [...region().querySelectorAll("[data-row-sessions]")].map((row) => row.getAttribute("data-row-sessions"));
    const recency = rows();
    expect(within(region()).queryByRole("button", { name: /Reorder/ })).toBeNull();
    await act(() => sidebarOrder.saveSidebarOrder({ custom: true, sessions: ["two", "one", "old"] }));
    expect(rows()).toEqual(["two", "one"]);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const id = this.querySelector("[data-row-sessions]")?.getAttribute("data-row-sessions");
      const top = Math.max(0, rows().indexOf(id ?? "")) * 40;
      return { x: 0, y: top, top, bottom: top + 32, left: 0, right: 200, width: 200, height: 32, toJSON() {} } as DOMRect;
    });
    const key = (target: Element | Document, code: string) => act(async () => { fireEvent.keyDown(target, { code, key: code === "Space" ? " " : code }); });
    const announced = () => [...document.querySelectorAll('[role="status"]')].map((node) => node.textContent).join(" ");
    const handle = within(region()).getByRole("button", { name: "Reorder Session two" });
    handle.focus();
    await key(handle, "Space");
    await waitFor(() => expect(announced()).toContain("Picked up Session two. Position 1 of 2."));
    await new Promise((resolve) => setTimeout(resolve, 0));
    await key(document, "ArrowDown");
    await waitFor(() => expect(announced()).toContain("Moved Session two. Position 2 of 2."));
    await key(document, "Space");
    await waitFor(() => expect(rows()).toEqual(["one", "two"]));
    expect(mocks.invoke).toHaveBeenCalledWith("set_sidebar_order", { patch: { sessions: ["one", "two"] } });
    expect(savedOrder.sessions).toEqual(["one", "two", "old"]);
    expect(local.getLocalSections().sections[0]!.sessions).toEqual(["one", "two"]);
    await act(() => sidebarOrder.saveSidebarOrder({ sessions: ["two", "one"], custom: false }));
    expect(rows()).toEqual(recency);
    await act(() => sidebarOrder.saveSidebarOrder({ custom: true }));
    expect(rows()).toEqual(["two", "one"]);
    entries = [...entries, session("new", "/web", { created: "2026-11-02T00:00:00Z" })];
    await act(() => store.refreshEverything());
    await seed([section("Release", ["one", "two", "new"])]);
    expect(rows()).toEqual(["new", "two", "one"]);
    expect(document.querySelectorAll('[data-row-sessions="one"]')).toHaveLength(1);
  });

  it.each(["simple", "list"] as const)("creates, renames, changes emoji and deletes without changing sessions in %s layout", async (sidebarLayout) => {
    prefs.setPrefs({ sidebarLayout }); mount();
    // The sidebar has no standing New section row; a section is made from the command palette or a chat's menu.
    expect(screen.queryByRole("button", { name: "New section…" })).toBeNull();
    act(() => local.openSectionDialog({ kind: "create" }));
    fireEvent.change(screen.getByLabelText("Section name"), { target: { value: "Release" } });
    fireEvent.change(screen.getByLabelText(/Emoji/), { target: { value: "🚀" } });
    nextSections = [{ ...section("release", [], "Release"), emoji: "🚀" }];
    await submit("Create");
    expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", { edit: { kind: "create", name: "Release", emoji: "🚀", sessionIds: undefined } });
    expect(within(screen.getByRole("region", { name: "Release section" })).getByText("Drag sessions here")).toBeTruthy();
    await menu("Release", "Rename section…");
    fireEvent.change(screen.getByLabelText("Section name"), { target: { value: "Ship it" } });
    nextSections = [{ ...nextSections[0]!, name: "Ship it" }]; await submit("Save");
    expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", { edit: { kind: "rename", id: "release", name: "Ship it" } });
    await menu("Ship it", "Change emoji…");
    fireEvent.change(screen.getByLabelText(/Emoji/), { target: { value: "" } });
    nextSections = [{ ...nextSections[0]!, emoji: null }]; await submit("Save");
    expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", { edit: { kind: "emoji", id: "release", emoji: null } });
    await seed([section("release", ["one", "two", "old"], "Ship it")]);
    expect(within(screen.getByRole("region", { name: "Ship it section" })).getAllByRole("listitem")).toHaveLength(2);
    await menu("Ship it", "Delete section…");
    expect(screen.getByRole("dialog").textContent).toContain("No sessions are deleted or archived");
    nextSections = []; await submit("Delete section");
    expect(screen.queryByRole("region", { name: "Ship it section" })).toBeNull();
    expect(store.getSessionStore().sessions).toEqual(entries);
    expect(screen.getAllByRole("button", { name: /^(No branch, )?Session one$/ })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: /^(No branch, )?Session two$/ })).toHaveLength(1);
    expect(mocks.invoke.mock.calls.some(([command]) => /archive|delete_session/.test(command))).toBe(false);
  });

  it.each(["simple", "list", "status"] as const)("moves by the row menu and keeps memberships on remount in %s layout", async (sidebarLayout) => {
    prefs.setPrefs({ sidebarLayout });
    await seed([section("Release"), section("Bugs", ["two"])]);
    const view = mount();
    fireEvent.contextMenu(screen.getByRole("button", { name: /^(No branch, )?Session one$/ }));
    const trigger = await screen.findByRole("menuitem", { name: "Move to section" });
    fireEvent.keyDown(trigger, { key: "ArrowRight" });
    nextSections = [section("Release", ["one"]), section("Bugs", ["two"])];
    // Each section with its count, a check on the one it is in, and no "Main list".
    expect(screen.queryByRole("menuitem", { name: "Main list" })).toBeNull();
    expect(screen.getByRole("menuitemradio", { name: "Bugs" }).textContent).toContain("1");
    expect(screen.getByRole("menuitemradio", { name: "Release" }).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Release" }));
    await waitFor(() => expect(within(screen.getByRole("region", { name: "Release section" })).getByText("Session one")).toBeTruthy());
    expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", { edit: { kind: "move", sessionIds: ["one"], sectionId: "Release" } });
    // The header names the section and counts its sessions (02.14).
    fireEvent.click(within(screen.getByRole("region", { name: "Release section" })).getByRole("button", { name: "Release 1" }));
    expect(screen.queryByText("Session one")).toBeNull();
    view.unmount(); mount();
    expect(within(screen.getByRole("region", { name: "Release section" })).getByRole("button", { name: "Release 1" }).getAttribute("aria-expanded")).toBe("false");
    await menu("Bugs", "Move section up");
    expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", { edit: { kind: "reorder", id: "Bugs", by: -1 } });
  });

  it("moves the selected local session from the command palette and starts a new session in its section", async () => {
    await seed([section("Release", ["one"])]);
    mount();
    act(() => store.selectSession("one"));
    const palette = render(<CommandPalette open onOpenChange={() => {}} onOpenSettings={() => {}} onCreated={() => {}} />);
    fireEvent.change(screen.getByLabelText("Command palette search"), { target: { value: "Move to section" } });
    fireEvent.click(await screen.findByRole("option", { name: /Move to section/ }));
    // PRO-401: a view of the palette, not a dialog, and it opens on the section the session is in.
    expect(local.getLocalSections().dialog).toBeNull();
    const current = await screen.findByRole("option", { name: /^Release/ });
    expect(current.getAttribute("aria-selected")).toBe("true");
    expect(current.textContent).toBe("Release1 session");
    expect(within(current).getByLabelText("Current section")).toBeTruthy();
    nextSections = [section("Release")];
    fireEvent.click(screen.getByRole("option", { name: /^Remove from section/ }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", { edit: { kind: "move", sessionIds: ["one"], sectionId: null } }));
    palette.unmount();
    fireEvent.click(screen.getByRole("button", { name: "New session in Release" }));
    expect(store.getSessionStore()).toMatchObject({ view: "new", newSessionChat: true, newSessionSectionId: "Release" });
    act(() => store.closeNewSession());
    expect(store.getSessionStore().newSessionSectionId).toBeNull();
    await act(() => store.startChat());
    expect(store.getSessionStore().newSessionSectionId).toBeNull();
  });

  it.each(["simple", "list", "status"] as const)("keeps archived membership and narrows sections with filters in %s layout", async (sidebarLayout) => {
    prefs.setPrefs({ sidebarLayout });
    entries[0]!.tabs[0]!.status = "waiting";
    await act(() => store.refreshEverything());
    await seed([section("Release", ["one", "old"]), section("Bugs", ["two"])]);
    mount();
    expect(screen.queryByText("Session old")).toBeNull();
    act(() => store.setShowArchived(true));
    expect(within(screen.getByRole("region", { name: "Release section" })).getByText("Session old")).toBeTruthy();
    act(() => filter.setSidebarFilter("needs"));
    expect(screen.queryByRole("region", { name: "Bugs section" })).toBeNull();
    expect(screen.queryByText("Session old")).toBeNull();
    expect(within(screen.getByRole("region", { name: "Release section" })).getByText("Session one")).toBeTruthy();
  });

  it.each(["simple", "list", "status"] as const)("combines section membership with creation order and project filtering in %s layout", async (sidebarLayout) => {
    entries[0]!.tabs[0]!.status = "in_progress";
    entries[1]!.tabs[0]!.status = "completed";
    entries[2]!.tabs[0]!.status = "in_progress";
    entries.push(session("newer", "/web", { created: "2026-11-03T00:00:00Z", tabs: [{ id: "newer-tab", harness: "claude", model: "", permissionMode: "manual", status: "in_progress", created: "", modified: "" }] }));
    entries.push(session("outside", "/web", { tabs: [{ id: "outside-tab", harness: "claude", model: "", permissionMode: "manual", status: "in_progress", created: "", modified: "" }] }));
    await act(() => store.refreshEverything());
    await seed([section("Release", ["one", "two", "old", "newer"])]);
    prefs.setPrefs({ sidebarLayout, sidebarSort: "created", sidebarProject: "/web" });
    mount();
    const release = screen.getByRole("region", { name: "Release section" });
    expect(within(release).getAllByRole("button", { name: /^Session / }).map((row) => within(row).getByText(/^Session /).textContent)).toEqual(["Session newer", "Session one"]);
    expect(screen.getAllByText("Session one")).toHaveLength(1);
    expect(screen.queryByText("Session two")).toBeNull();
    expect(screen.queryByText("Session old")).toBeNull();
    if (sidebarLayout === "status") {
      expect(within(release).getByRole("button", { name: "Running 2" })).toBeTruthy();
      expect(within(release).queryByRole("button", { name: /^Unread/ })).toBeNull();
      fireEvent.click(within(release).getByRole("button", { name: "Running 2" }));
      // Folded, its rows stay mounted for the slide but leave the accessibility tree.
      expect(screen.queryByRole("button", { name: "Session one" })).toBeNull();
      expect(screen.getByRole("button", { name: "Session outside" })).toBeTruthy();
      expect(prefs.getPrefs().sidebarSections["status:local-section:Release:running"]).toBe("collapsed");
      fireEvent.click(within(release).getByRole("button", { name: "Running 2" }));
    }
    act(() => store.setShowArchived(true));
    const archivedRelease = within(screen.getByTestId("sidebar-archived-view")).getByRole("region", { name: "Release section" });
    expect(within(archivedRelease).getByText("Session old")).toBeTruthy();
    expect(screen.getAllByText("Session old")).toHaveLength(1);
    if (sidebarLayout === "status") expect(within(archivedRelease).getByRole("button", { name: "Running 1" })).toBeTruthy();
  });

  it("copies the real branch while a cross-project section row also names its project", async () => {
    entries[0]!.branch = "release";
    await act(() => store.refreshEverything());
    await seed([section("Release", ["one"])]);
    mocks.copyText.mockResolvedValue(undefined);
    mount();
    // The row is its title; where it lives, project and branch, is in its tooltip (PRO-384).
    const release = screen.getByRole("region", { name: "Release section" });
    expect(release.querySelector("[data-row-place=\"Web · release · Session one\"]")).toBeTruthy();
    expect(within(release).queryByText("Web · release")).toBeNull();
    fireEvent.contextMenu(screen.getByText("Session one"));
    fireEvent.keyDown(await screen.findByRole("menuitem", { name: "Copy" }), { key: "ArrowRight" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Branch name" }));
    expect(mocks.copyText).toHaveBeenCalledWith("release");
  });

  it("keeps a failed rename open and ignores an older window event", async () => {
    await seed([section("Release", ["one"])]); mount();
    await menu("Release", "Rename section…");
    fireEvent.change(screen.getByLabelText("Section name"), { target: { value: "Ship it" } });
    const base = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation((command, args) => command === "edit_local_section" ? Promise.reject(new Error("Disk is full")) : base(command, args));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Disk is full");
    expect(local.getLocalSections().sections[0]!.name).toBe("Release");
    act(() => mocks.listeners.get("local_sections_changed")?.({ payload: { revision: saved.revision - 1, sections: [] } }));
    expect(local.getLocalSections().sections[0]!.name).toBe("Release");
  });

  it("hides workstream UI and undo toast when experimental.portfolio is off", async () => {
    entries = [
      session("mgr", "/web", { title: "Schema Manager" }),
      session("run", "/web", { title: "Active worker", tabs: [{ id: "run-tab", harness: "claude", model: "", permissionMode: "auto", status: "in_progress", created: "", modified: "" }] }),
      session("idle", "/web", { title: "Idle worker" }),
      session("done", "/web", { title: "Done worker", manualStatus: "done" }),
    ];
    await act(() => store.refreshEverything());
    const wsSection: LocalSection = {
      id: "ws-1",
      name: "Schema v3",
      sessions: ["mgr", "run", "idle", "done"],
      workstream: {
        priority: 1,
        managerSessionIds: ["mgr"],
        state: "active",
        compactSidebar: true,
      },
    };
    await seed([wsSection]);
    mount();
    const region = screen.getByRole("region", { name: "Schema v3 section" });
    expect(region.querySelector("[data-workstream-priority]")).toBeNull();
    expect(region.querySelector("[data-workstream-running]")).toBeNull();
    expect(region.querySelector("[data-workstream-manager-crown]")).toBeNull();
    expect(region.querySelector("[data-workstream-compact-toggle]")).toBeNull();
    // All 4 sessions stay expanded (no compact folding when portfolio flag is off).
    expect(within(region).getByText("Idle worker")).toBeTruthy();
    expect(within(region).getByText("Done worker")).toBeTruthy();
    // Menu omits workstream-only actions.
    fireEvent.click(screen.getByRole("button", { name: "Menu for section Schema v3" }));
    expect(screen.queryByRole("menuitem", { name: /Open in Portfolio/ })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /Compact agent rows/ })).toBeNull();
    // Agent sidebar edit toast stays hidden when portfolio flag is off.
    act(() => {
      mocks.listeners.get("sections_changed")?.({
        payload: {
          state: { revision: saved.revision + 1, sections: [wsSection] },
          edit: { editId: "edit-1", actorLabel: "Portfolio Manager", summary: "Updated Schema v3", revertible: true },
        },
      });
    });
    expect(screen.queryByTestId("agent-sidebar-edit-toast")).toBeNull();
  });

  it("renders workstream priority, running pill, manager crown, compact folding, menu actions, and undoable toast when experimental.portfolio is on", async () => {
    entries = [
      session("mgr", "/web", { title: "Schema Manager", manualStatus: "done" }),
      session("run", "/web", { title: "Active worker", tabs: [{ id: "run-tab", harness: "claude", model: "", permissionMode: "auto", status: "in_progress", created: "", modified: "" }] }),
      session("idle", "/web", { title: "Idle worker" }),
      session("done", "/web", { title: "Done worker", manualStatus: "done" }),
      session("canceled", "/web", { title: "Canceled worker", manualStatus: "canceled", tabs: [{ id: "canceled-tab", harness: "claude", model: "", permissionMode: "manual", status: "completed", created: "", modified: "" }] }),
      session("unsectioned", "/api", { title: "Regular project session" }),
    ];
    await act(() => store.refreshEverything());
    act(() => {
      experimentalSettings.noteExperimentalSettings({
        nativeCodex: false,
        orchestratorRuns: false,
        localVmTasks: false,
        experimentalChatTerminalHandoff: false,
        experimentalLegacyPtyAgent: false,
        worktreeFromRemoteMain: true,
        antigravityClaudeGptLimits: false,
        portfolio: true,
      } as never);
    });
    const wsSection: LocalSection = {
      id: "ws-1",
      name: "Schema v3",
      sessions: ["mgr", "run", "idle", "done", "canceled"],
      workstream: {
        priority: 1,
        managerSessionIds: ["mgr"],
        state: "active",
        compactSidebar: true,
      },
    };
    const plainSection: LocalSection = section("plain-1", [], "Plain notes");
    await seed([wsSection, plainSection]);
    mount();

    // Plain section without workstream remains plain even when portfolio is on.
    const plainRegion = screen.getByRole("region", { name: "Plain notes section" });
    expect(plainRegion.querySelector("[data-workstream-priority]")).toBeNull();

    // Workstream section shows priority badge, running count pill, manager crown, and folds idle/done workers.
    const wsRegion = screen.getByRole("region", { name: "Schema v3 section" });
    expect(wsRegion.querySelector("[data-workstream-priority]")?.textContent).toBe("P1");
    expect(wsRegion.querySelector("[data-workstream-running]")?.textContent).toBe("1 run");
    expect(wsRegion.querySelector('[data-workstream-manager-crown="mgr"]')).toBeTruthy();
    expect(within(wsRegion).getByText("Schema Manager")).toBeTruthy();
    expect(within(wsRegion).getByText("Active worker")).toBeTruthy();
    expect(within(wsRegion).queryByText("Idle worker")).toBeNull();
    expect(within(wsRegion).queryByText("Done worker")).toBeNull();

    // Regular unsectioned project session below stays untouched.
    expect(screen.getByText("Regular project session")).toBeTruthy();

    // Clicking compact disclosure expands folded worker rows (canceled counts as idle, not done; manager is excluded).
    const toggle = wsRegion.querySelector<HTMLButtonElement>('[data-workstream-compact-toggle="ws-1"]')!;
    expect(toggle.textContent).toBe("2 idle · 1 done");
    fireEvent.click(toggle);
    expect(within(wsRegion).getByText("Idle worker")).toBeTruthy();
    expect(within(wsRegion).getByText("Done worker")).toBeTruthy();
    expect(within(wsRegion).getByText("Canceled worker")).toBeTruthy();

    // Menu: Archive finished threads excludes both canceled workers and manager threads.
    fireEvent.click(screen.getByRole("button", { name: "Menu for section Schema v3" }));
    expect(await screen.findByRole("menuitem", { name: "Archive 1 finished threads" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

    // Menu: Open in Portfolio dispatches custom event.
    const opened: string[] = [];
    const onOpenPortfolio = (ev: Event) => opened.push((ev as CustomEvent<{ sectionId: string }>).detail.sectionId);
    window.addEventListener("terminalx:open-portfolio-workstream", onOpenPortfolio);
    await menu("Schema v3", "Open in Portfolio");
    window.removeEventListener("terminalx:open-portfolio-workstream", onOpenPortfolio);
    expect(opened).toEqual(["ws-1"]);

    // Menu: Compact worker rows toggles compactSidebar.
    nextSections = [{ ...wsSection, workstream: { ...wsSection.workstream!, compactSidebar: false } }, plainSection];
    fireEvent.click(screen.getByRole("button", { name: "Menu for section Schema v3" }));
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: /Compact agent rows/ }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", {
      edit: { kind: "setCompact", id: "ws-1", compactSidebar: false },
    }));

    // Menu: Set standing priority dialog submits setPriority edit.
    nextSections = [{ ...wsSection, workstream: { ...wsSection.workstream!, priority: 2, priorityBasis: "Rebalanced" } }, plainSection];
    await menu("Schema v3", "Set standing priority…");
    fireEvent.change(screen.getByLabelText("Priority rank"), { target: { value: "2" } });
    fireEvent.change(screen.getByLabelText("Rationale (optional)"), { target: { value: "Rebalanced" } });
    await submit("Save");
    expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", {
      edit: { kind: "setPriority", id: "ws-1", priority: 2, basis: "Rebalanced" },
    });

    // Agent sidebar edit toast appears on sections_changed and Undo invokes revert.
    nextSections = [wsSection, plainSection];
    act(() => {
      mocks.listeners.get("sections_changed")?.({
        payload: {
          state: { revision: saved.revision + 1, sections: [wsSection, plainSection] },
          edit: { editId: "edit-42", actorLabel: "Portfolio Manager", summary: "Paused Ingestion", revertible: true },
        },
      });
    });
    const toast = await screen.findByTestId("agent-sidebar-edit-toast");
    expect(toast.textContent).toContain("Sidebar updated by Portfolio Manager");
    const answer = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementationOnce(async (command: string) => { throw new Error(`${command}: the sections changed since`); });
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    // An Undo that fails says so, and stays to be tried again.
    const { getErrorToasts, dismissError } = await import("@/lib/errorToasts");
    await waitFor(() => expect(getErrorToasts().map((entry) => entry.action)).toContain("Couldn't undo the sidebar change"));
    for (const entry of getErrorToasts()) dismissError(entry.id);
    mocks.invoke.mockImplementation(answer);
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("edit_local_section", {
      edit: { kind: "revert", editId: "edit-42" },
    }));
    await waitFor(() => expect(screen.queryByTestId("agent-sidebar-edit-toast")).toBeNull());
  });

  it.each(["simple", "list"] as const)("steps through a compact workstream in the order its rows are drawn in %s layout", async (sidebarLayout) => {
    const at = (hour: number) => ({ lastMessageAt: `2026-11-02T0${hour}:00:00Z` });
    const tab = (id: string, status: "in_progress" | "idle") => ({ tabs: [{ id: `${id}-tab`, harness: "claude" as const, model: "", permissionMode: "auto" as const, status, created: "", modified: "" }] });
    entries = [
      session("idle", "/web", at(5)),
      session("run", "/web", { ...at(4), ...tab("run", "in_progress") }),
      session("resting", "/web", at(3)),
      session("lead", "/web", at(2)),
    ];
    prefs.setPrefs({ sidebarLayout, sidebarGroupBy: "none", animations: false });
    await act(() => store.refreshEverything());
    act(() => experimentalSettings.noteExperimentalSettings({ portfolio: true } as never));
    await seed([{ ...section("ws", ["idle", "run", "resting", "lead"], "Schema"), workstream: { managerSessionIds: ["lead"], state: "active", compactSidebar: true } }]);
    mount();
    const region = screen.getByRole("region", { name: "Schema section" });
    const rows = () => [...region.querySelectorAll("[data-row-sessions]")].map((row) => row.getAttribute("data-row-sessions"));
    expect(rows()).toEqual(["run", "lead"]);
    fireEvent.click(region.querySelector('[data-workstream-compact-toggle="ws"]')!);
    const drawn = rows();
    expect(drawn).toEqual(["run", "lead", "idle", "resting"]);

    const { selectVisibleSessionAt, stepVisibleSession } = await import("@/lib/sessionNavigation");
    act(() => store.selectSession("run"));
    const steps = drawn.map(() => { act(() => stepVisibleSession(1)); return store.getSessionStore().selectedSessionId; });
    expect(steps).toEqual(["lead", "idle", "resting", "run"]);
    // The numbers go to the rows that are always on screen, never to a folded one.
    act(() => { selectVisibleSessionAt(1); });
    expect(store.getSessionStore().selectedSessionId).toBe("lead");
  });
});
