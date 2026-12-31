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

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ revealItemInDir: vi.fn(), openUrl: vi.fn() }));
vi.mock("@/components/layout/AppShell", () => ({ TITLEBAR_INSET: 78 }));

const { CommandPalette } = await import("./CommandPalette");
const store = await import("@/lib/sessions");
const { searchSettings } = await import("@/lib/settingsSearch");
const { onProjectSettingsRequest } = await import("@/lib/projectAdded");
const { noteExperimentalSettings } = await import("@/lib/experimentalSettings");

beforeEach(async () => {
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "list_projects") return { projects: [{ path: "/alpha", name: "Alpha" }], lastSelected: "/alpha" };
    if (command === "list_sessions" || command === "list_workspaces" || command === "list_harnesses") return [];
    return null;
  });
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.scrollTo = vi.fn() as unknown as typeof Element.prototype.scrollTo;
  await act(async () => {
    await store.refreshEverything();
    store.selectSession(null);
  });
});

afterEach(async () => {
  cleanup();
  // Radix FocusScope dispatches its unmount event from a 0 ms timer. Let it run
  // while jsdom is still installed: after the file's environment is torn down
  // it throws an uncaught "parameter 1 is not of type 'Event'".
  await new Promise((resolve) => setTimeout(resolve, 0));
});

function palette() {
  const props = { onOpenChange: vi.fn(), onOpenSettings: vi.fn(), onCreated: vi.fn() };
  const view = render(<CommandPalette open {...props} />);
  return { ...view, ...props, props, input: screen.getByLabelText("Command palette search") };
}

async function narrowToSettings(input: HTMLElement) {
  fireEvent.change(input, { target: { value: "Search settings" } });
  fireEvent.click(await screen.findByRole("option", { name: /Search settings…/ }));
  await waitFor(() => expect(input.getAttribute("placeholder")).toBe("Search settings…"));
}

function groupIds() {
  return screen.getAllByRole("group").map((group) => group.getAttribute("aria-labelledby"));
}

describe("settings in the command palette", () => {
  it("opens the copy-pattern row in repository settings", async () => {
    const { input, onOpenSettings } = palette();
    await narrowToSettings(input);
    fireEvent.change(input, { target: { value: "worktreeinclude" } });
    await screen.findByRole("option", { name: /Files to copy/ });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onOpenSettings).toHaveBeenCalledWith("repositories.filesToCopy"));
  });

  it("lists rows from the registry, not sections, and opens the chosen row with Enter", async () => {
    const { input, onOpenSettings, onOpenChange } = palette();
    fireEvent.change(input, { target: { value: "text size" } });
    const group = await screen.findByRole("group", { name: "Settings" });
    const rows = within(group).getAllByRole("option");
    // The rows are the registry's own, best first, each saying the page it is on.
    expect(rows.map((row) => row.id)).toEqual(searchSettings("text size").slice(0, rows.length).map((match) => `palette:setting:${match.id}`));
    expect(rows[0].id).toBe("palette:setting:general.textSize");
    expect(rows[0].textContent).toContain("Text size");
    expect(rows[0].textContent).toContain(`Appearance · ${searchSettings("text size")[0].row.description}`);
    expect(rows[0].querySelector("mark")?.textContent).toBe("Text");
    // No section entry stands in for the row.
    expect(within(group).queryByRole("option", { name: /^General/ })).toBeNull();
    // The best match is the first row in the list, so Enter opens it.
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(onOpenSettings).toHaveBeenCalledWith("general.textSize"));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it.each(["font", "theme", "worktree"])("lists for %s the rows the row search finds, in its order", async (query) => {
    const { input } = palette();
    fireEvent.change(input, { target: { value: query } });
    const rows = within(await screen.findByRole("group", { name: "Settings" })).getAllByRole("option");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.map((row) => row.id)).toEqual(searchSettings(query).slice(0, rows.length).map((match) => `palette:setting:${match.id}`));
  });

  it.each([["agent-switchboard-mcp", "command:connect-app"], ["mcp-server", "project"]])("puts connecting an app first for mcp, beside a project called %s", async (name, first) => {
    const usual = mocks.invoke.getMockImplementation()!;
    mocks.invoke.mockImplementation(async (command: string) => (command === "list_projects" ? { projects: [{ path: `/${name}`, name }], lastSelected: `/${name}` } : usual(command)));
    await act(async () => { await store.refreshEverything(); });
    const { input } = palette();
    fireEvent.change(input, { target: { value: "mcp" } });
    await screen.findByRole("option", { name: /MCP: use TerminalX in another app/ });
    expect(screen.getAllByRole("option")[0].id).toContain(first);
  });

  it("puts a strong settings match ahead of the commands, and an exact command ahead of settings", async () => {
    const { input } = palette();
    fireEvent.change(input, { target: { value: "status bar" } });
    await screen.findByRole("group", { name: "Settings" });
    expect(screen.getByRole("option", { name: /Toggle status bar/ })).toBeTruthy();
    expect(groupIds().indexOf("palette-group-settings")).toBeLessThan(groupIds().indexOf("palette-group-commands"));
    expect(screen.getAllByRole("option")[0].id).toBe("palette:setting:general.statusBar");
    fireEvent.change(input, { target: { value: "home" } });
    await waitFor(() => expect(screen.getAllByRole("option")[0].id).toBe("command:shortcut:app.home"));
    expect(groupIds().indexOf("palette-group-commands")).toBeLessThan(groupIds().indexOf("palette-group-settings"));
  });

  it("highlights a description match after the row's page", async () => {
    const { input } = palette();
    await narrowToSettings(input);
    fireEvent.change(input, { target: { value: "tone" } });
    const sounds = await screen.findByRole("option", { name: /^Sounds/ });
    expect(sounds.querySelector("mark")?.textContent).toBe("tone");
  });

  it("shows the five tabs, and Search settings… narrows to settings with the Settings tab selected", async () => {
    const { input, onOpenChange } = palette();
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["All", "Sessions", "Projects", "Actions", "Settings"]);
    expect(screen.getByRole("tab", { name: "All" }).getAttribute("aria-selected")).toBe("true");
    await narrowToSettings(input);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole("tab", { name: "Settings" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "All" }).getAttribute("aria-selected")).toBe("false");
    // With nothing typed: the Settings pages and each project's settings, and nothing else.
    expect(groupIds()).toEqual(["palette-group-settings-pages", "palette-group-settings-projects"]);
    expect(screen.getByRole("group", { name: "Settings pages" })).toBeTruthy();
    fireEvent.change(input, { target: { value: "sounds" } });
    await screen.findByRole("option", { name: /^Sounds/ });
    // Typed for: only setting rows, no command, session or project, though commands match "sounds" too.
    expect(groupIds()).toEqual(["palette-group-settings"]);
    expect(screen.getAllByRole("option").every((option) => option.id.startsWith("palette:setting:"))).toBe(true);
  });

  it("finds a row behind an Experimental switch only while it is on, and at once when it turns on", async () => {
    const switches = (orchestratorRuns: boolean) => noteExperimentalSettings({ nativeCodex: false, showSessionCost: false, orchestratorRuns });
    act(() => switches(false));
    try {
      const { input } = palette();
      await narrowToSettings(input);
      fireEvent.change(input, { target: { value: "orchestrator" } });
      expect(screen.queryByRole("option", { name: /^Orchestration runs/ })).toBeNull();
      expect(screen.queryByRole("option", { name: /^Runs/ })).toBeNull();
      act(() => switches(true));
      expect(await screen.findByRole("option", { name: /^Runs/ })).toBeTruthy();
      act(() => switches(false));
      await waitFor(() => expect(screen.queryByRole("option", { name: /^Runs/ })).toBeNull());
    } finally {
      act(() => noteExperimentalSettings({ nativeCodex: false, showSessionCost: false, orchestratorRuns: false }));
    }
  });

  it("lists every Settings page on one line with nothing typed, opens one, and moves with the arrows", async () => {
    const { input, onOpenSettings } = palette();
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    expect(input.getAttribute("placeholder")).toBe("Search settings…");
    const results = screen.getAllByRole("option");
    const pages = within(screen.getByRole("group", { name: "Settings pages" })).getAllByRole("option");
    // Orchestrator and Local VMs are behind their Experimental switches, which are off.
    expect(pages).toHaveLength(26);
    expect(pages.map((row) => row.id)).toContain("palette:settings-page:conversations");
    expect(pages.map((row) => row.id)).toContain("palette:settings-page:browser");
    expect(pages.map((row) => row.id)).toContain("palette:settings-page:notifications");
    expect(pages.map((row) => row.id)).toContain("palette:settings-page:securitySandbox");
    expect(pages.map((row) => row.id)).toContain("palette:settings-page:swarm");
    expect(pages.map((row) => row.id)).toContain("palette:settings-page:defaultModels");
    expect(pages.map((row) => row.id)).toContain("palette:settings-page:git");
    expect(pages.map((row) => row.id)).toContain("palette:settings-page:machines");
    // PRO-463: Stats & usage, a page of Settings now.
    expect(pages.map((row) => row.id)).toContain("palette:settings-page:stats");
    // PRO-157: Advanced (design 09.29), with the agents' executables.
    expect(pages.map((row) => row.id)).toContain("palette:settings-page:advanced");
    expect(results).toHaveLength(pages.length + 1);
    expect(results.map((row) => row.id)).not.toContain("palette:settings-page:orchestrator");
    expect(results.map((row) => row.id)).not.toContain("palette:settings-page:localVms");
    expect(screen.getByRole("option", { name: /^Secrets and variables/ })).toBeTruthy();
    // PRO-131: the repository pages are titled Projects and the templates page Project templates; their ids are unchanged.
    expect(screen.getByRole("option", { name: /^Project templates/ }).id).toBe("palette:settings-page:projects");
    expect(screen.getByRole("option", { name: /^ProjectsProject paths/ }).textContent).toBe("ProjectsProject paths, preview URLs, files to copy, scripts, actions and workspace cleanup");
    expect(screen.getByRole("option", { name: /^ProjectsProject paths/ }).id).toBe("palette:settings-page:repositories");
    expect(screen.queryByRole("option", { name: /^Repositories/ })).toBeNull();
    // The footer says the pages are not all there is (design 07.05).
    expect(screen.getByText("Type to search every setting, not only pages")).toBeTruthy();
    expect(screen.getByText("↑↓ to move")).toBeTruthy();
    expect(screen.getByText("↵ to open")).toBeTruthy();
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(input.getAttribute("aria-activedescendant")).toBe(results.at(-1)!.id);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe(results[0].id);
    fireEvent.keyDown(input, { key: "Enter" });
    // PRO-401: the pages are in design 07.05's order, General first.
    expect(pages.slice(0, 11).map((row) => row.id.replace("palette:settings-page:", ""))).toEqual(["general", "account", "appearance", "shortcuts", "notifications", "integrations", "devices", "machines", "stats", "agents", "conversations"]);
    await waitFor(() => expect(onOpenSettings).toHaveBeenCalledWith("general"));
  });

  it("lists each project under the pages, and opens that project's settings", async () => {
    const { input, onOpenChange, onOpenSettings } = palette();
    const requested = vi.fn();
    const stop = onProjectSettingsRequest(requested);
    try {
      fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
      const projects = within(screen.getByRole("group", { name: "Projects" })).getAllByRole("option");
      expect(projects.map((row) => row.textContent)).toEqual(["AlphaScripts, files to copy and workspace cleanup"]);
      fireEvent.click(projects[0]);
      await waitFor(() => expect(requested).toHaveBeenCalledWith("/alpha", "scripts"));
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(onOpenSettings).not.toHaveBeenCalled();
    } finally { stop(); }
    // Typed for, a project's settings are found as rows; the project list is gone.
    fireEvent.change(input, { target: { value: "scripts" } });
    await screen.findByRole("option", { name: /^Scripts/ });
    expect(groupIds()).toEqual(["palette-group-settings"]);
  });

  it("drops the pages hint once a setting is typed for, and outside the Settings tab", async () => {
    const { input } = palette();
    expect(screen.queryByText("Type to search every setting, not only pages")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    expect(screen.getByText("Type to search every setting, not only pages")).toBeTruthy();
    fireEvent.change(input, { target: { value: "theme" } });
    await screen.findByRole("option", { name: /^Theme/ });
    expect(screen.queryByText("Type to search every setting, not only pages")).toBeNull();
  });

  it("leaves the settings scope with Backspace or the All tab", async () => {
    const { input } = palette();
    await narrowToSettings(input);
    fireEvent.keyDown(input, { key: "Backspace" });
    expect(await screen.findByRole("group", { name: "App" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "All" }).getAttribute("aria-selected")).toBe("true");
    await narrowToSettings(input);
    fireEvent.click(screen.getByRole("tab", { name: "All" }));
    expect(input.getAttribute("placeholder")).not.toBe("Search settings…");
    expect(await screen.findByRole("group", { name: "App" })).toBeTruthy();
  });

  it("narrows to commands under Actions and keeps the query across tabs", async () => {
    const { input } = palette();
    fireEvent.change(input, { target: { value: "theme" } });
    await screen.findByRole("group", { name: "Settings" });
    expect(screen.getByRole("group", { name: "App" })).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Actions" }));
    expect((input as HTMLInputElement).value).toBe("theme");
    expect(input.getAttribute("placeholder")).toBe("Search actions…");
    await waitFor(() => expect(groupIds()).toEqual(["palette-group-commands"]));
    expect(screen.getAllByRole("option").every((option) => option.id.startsWith("command:"))).toBe(true);
    fireEvent.click(screen.getByRole("tab", { name: "Settings" }));
    expect(await screen.findByRole("option", { name: /^Theme/ })).toBeTruthy();
    expect(groupIds()).toEqual(["palette-group-settings"]);
  });

  it("keeps settings searches out of file and issue lookups and reports no matches", async () => {
    const { input } = palette();
    await narrowToSettings(input);
    mocks.invoke.mockClear();
    fireEvent.change(input, { target: { value: "text size" } });
    await screen.findByRole("option", { name: /Text size/ });
    // The ordinary file lookup is debounced for 45 ms.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 80)); });
    expect(mocks.invoke).not.toHaveBeenCalledWith("search_files", expect.anything());
    fireEvent.change(input, { target: { value: "https://github.com/acme/app/issues/127" } });
    expect((await screen.findByRole("status")).textContent).toBe("No settings match https://github.com/acme/app/issues/127");
    expect(screen.queryByRole("group", { name: "Smart input" })).toBeNull();
    expect(mocks.invoke).not.toHaveBeenCalledWith("issue_details", expect.anything());
  });

  it("closes with Escape and resets the scope on the next opening", async () => {
    const { input, onOpenChange, props, rerender } = palette();
    await narrowToSettings(input);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    rerender(<CommandPalette open={false} {...props} />);
    rerender(<CommandPalette open {...props} />);
    expect(await screen.findByRole("group", { name: "App" })).toBeTruthy();
    expect(screen.getByLabelText("Command palette search").getAttribute("placeholder")).not.toBe("Search settings…");
    expect(screen.getByRole("tab", { name: "All" }).getAttribute("aria-selected")).toBe("true");
  });

  it("renders a 16px opaque popover overlay with persistent thin scrollbar and bottom scroll fade", async () => {
    palette();
    const dialog = await screen.findByTestId("command-palette-dialog");
    expect(dialog.className).toContain("rounded-[16px]");
    expect(dialog.className).toContain("bg-popover");
    expect(dialog.className).not.toContain("bg-popover/95");
    expect(screen.getByRole("listbox", { name: "Results" }).className).toContain("scrollbar-thin");
    expect(screen.getByRole("listbox", { name: "Results" }).className).toContain("pb-5");
    expect(screen.getByTestId("command-palette-scroll-fade")).toBeTruthy();
  });
});
