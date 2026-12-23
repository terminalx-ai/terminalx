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
import type { Bot, BotList, BotRoleTemplate } from "@/types/bots";
import type { SessionEntry, TabStatus } from "@/types/session";

const mocks = vi.hoisted(() => ({
  api: {
    list: vi.fn(),
    templates: vi.fn(),
    create: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    pauseAll: vi.fn(),
    resumeAll: vi.fn(),
    pauseHeld: vi.fn(),
    spentToday: vi.fn(),
  },
  switches: { bots: true } as { bots: boolean } | null,
  /** The signed-in account's organizations; null leaves the account as the app starts, signed out. */
  organizations: null as { id: string; name: string; slug: string; role: string }[] | null,
}));

// Whole, not over the real module: that one loads the naming rule before this mock is in place.
vi.mock("@/lib/account", () => {
  const signedOut = { status: { state: "signed-out", identity: null, expiresAt: null, lastError: null }, ready: true, busy: false };
  let signedIn: { of: unknown; account: unknown } | null = null;
  const account = () => {
    if (!mocks.organizations) return signedOut;
    if (signedIn?.of !== mocks.organizations) signedIn = { of: mocks.organizations, account: { ...signedOut, status: { ...signedOut.status, state: "signed-in", organizations: mocks.organizations } } };
    return signedIn!.account;
  };
  return { useAccount: account, getAccount: account, subscribeAccount: () => () => {}, refreshAccount: vi.fn(async () => undefined), refreshAccountRoles: vi.fn(async () => undefined), noteListedOrgRole: vi.fn() };
});

vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/api")>()), botsApi: mocks.api }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@/lib/experimentalSettings", () => ({ useExperimentalSettings: () => mocks.switches, getExperimentalSettings: () => mocks.switches }));

const { bootBots, resetBotsForTests } = await import("@/lib/bots");
const { getBotsPage, getBotInspectorRequest, resetBotsPageForTests, showHireBot, showBotsTeam } = await import("@/lib/botsPage");
const { getSessionStore, openAgents, upsertSession, patchTab, removeSessions } = await import("@/lib/sessions");
const { useLeaveBotsWhenOff } = await import("@/lib/botsPage");
const { conflictOf, resolveKeymap } = await import("@/lib/shortcuts");
const { BotsView } = await import("./BotsView");
const { TooltipProvider } = await import("@/components/ui/tooltip");
const { BotsSidebarSection, NO_BOTS_TEXT, resetBotsSidebarSkipForTests } = await import("./BotsSidebarSection");
const { groupRoles } = await import("./HireBot");
const { accessLabel, botSlugPreview, roleDuties, worksInLabel } = await import("./botLabels");

const bot = (id: string, name: string, extra: Partial<Bot> = {}): Bot => ({
  id, slug: name.toLowerCase(), name, roleTitle: "CTO", roleTemplateId: "cto", harness: "claude", model: "", access: "full", runsOn: "thisMac",
  reportsTo: "owner", worksIn: ["personal"], created: "2026-11-20T10:00:00Z", modified: "2026-11-20T10:00:00Z", ...extra,
});
const listOf = (revision: number, bots: Bot[], unreadable = 0): BotList => ({ revision, bots, unreadable });
const template = (id: string, title: string, extra: Partial<BotRoleTemplate> = {}): BotRoleTemplate => ({
  id, title, description: `${title} does its job.`, role: `# ${title}\n\n## What you do\n\n- First thing for ${title}.\n- Second thing.\n\n## How you work\n\n- Not listed.\n`,
  skills: ["code-review"], duties: [{ id: `${id}-duty`, title: `Duty of ${title}`, description: "", wake: { kind: "github", event: "pull_request" }, enabled: false }],
  ...extra,
});
const TEMPLATES = [
  template("cto", "CTO", { recommendedAccess: "full" }),
  template("watcher", "Watcher", { recommendedAccess: "full" }),
  template("security-auditor", "Security auditor", { recommendedAccess: "readReport" }),
  template("mystery", "Mystery role"),
];

function Screen() {
  return (
    <TooltipProvider>
      <nav aria-label="Sidebar"><BotsSidebarSection /></nav>
      <main><BotsView /></main>
    </TooltipProvider>
  );
}

async function boot(list: BotList | Error) {
  if (list instanceof Error) mocks.api.list.mockRejectedValue(list);
  else mocks.api.list.mockResolvedValue(list);
  await act(async () => {
    await bootBots();
  });
}

const sidebar = () => within(screen.getByRole("navigation", { name: "Sidebar" }));
const main = () => within(screen.getByRole("main"));

beforeEach(() => {
  for (const mock of Object.values(mocks.api)) mock.mockReset();
  mocks.api.templates.mockResolvedValue(TEMPLATES);
  mocks.api.pauseHeld.mockResolvedValue({ bots: [], entries: [], errors: [] });
  mocks.api.spentToday.mockResolvedValue({ usd: 0, day: "2026-11-20" });
  mocks.switches = { bots: true };
  mocks.organizations = null;
  resetBotsPageForTests();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  resetBotsForTests();
  resetBotsSidebarSkipForTests();
});

describe("Bots: the sidebar section and the first-bot page (PRO-467)", () => {
  it("shows nothing while the experimental switch is off", async () => {
    mocks.switches = { bots: false };
    await boot(listOf(1, [bot("1", "Atlas")]));
    render(<TooltipProvider><BotsSidebarSection /></TooltipProvider>);
    expect(screen.queryByTestId("bots-sidebar-section")).toBeNull();
  });

  it("with no bots: the sidebar's short empty text and the first-bot page with three roles and no stale copy", async () => {
    await boot(listOf(0, []));
    render(<Screen />);
    expect(sidebar().getByText(NO_BOTS_TEXT)).toBeTruthy();
    expect(await main().findByText("Hire your first bot")).toBeTruthy();
    await waitFor(() => expect(main().getAllByTestId("bots-role-card").map((card) => card.dataset.role)).toEqual(["cto", "watcher", "security-auditor"]));
    expect(main().getByRole("button", { name: /All 4 roles/ })).toBeTruthy();
    expect(main().getByText("A bot")).toBeTruthy();
    expect(main().queryByText(/come in a later build/i)).toBeNull();
    expect(main().queryByText(/Coming with the Needs you queue/i)).toBeNull();
  });

  it("never says there are no bots when records exist that cannot be read", async () => {
    await boot(listOf(2, [], 2));
    render(<Screen />);
    expect(sidebar().queryByText(NO_BOTS_TEXT)).toBeNull();
    expect(sidebar().getByTestId("bots-sidebar-unreadable").textContent).toMatch(/2 bots were saved by a newer TerminalX/);
    expect(main().queryByText("Hire your first bot")).toBeNull();
    expect(main().getByTestId("bots-unreadable")).toBeTruthy();
  });

  it("never says there are no bots when they could not be read", async () => {
    await boot(new Error("store is locked"));
    render(<Screen />);
    expect(sidebar().queryByText(NO_BOTS_TEXT)).toBeNull();
    expect(sidebar().getByRole("alert").textContent).toMatch(/store is locked/);
    expect(main().queryByText("Hire your first bot")).toBeNull();
  });

  it("hires from a first-bot card in one click and opens the newly hired bot directly", async () => {
    await boot(listOf(0, []));
    act(() => showBotsTeam());
    mocks.api.create.mockResolvedValue(bot("b1", "CTO"));
    render(<Screen />);
    fireEvent.click(await main().findByRole("button", { name: "Hire CTO" }));
    await waitFor(() => expect(mocks.api.create).toHaveBeenCalledWith("cto", "CTO"));
    await waitFor(() => expect(sidebar().getAllByTestId("bot-row")).toHaveLength(1));
    expect(sidebar().queryByText(NO_BOTS_TEXT)).toBeNull();
    expect([getSessionStore().view, getSessionStore().selectedBotId]).toEqual(["bot", "b1"]);
  });

  it("says why a one-click hire failed and lets it be tried again", async () => {
    await boot(listOf(0, []));
    mocks.api.create.mockRejectedValue("The bots' store is read-only.");
    render(<Screen />);
    fireEvent.click(await main().findByRole("button", { name: "Hire CTO" }));
    expect((await main().findByRole("alert")).textContent).toMatch(/read-only/);
    expect(main().getByText("Hire your first bot")).toBeTruthy();
    await waitFor(() => expect((main().getByRole("button", { name: "Hire CTO" }) as HTMLButtonElement).disabled).toBe(false));
    expect(sidebar().queryAllByTestId("bot-row")).toHaveLength(0);
  });
});

describe("Bots: a bot's own view (PRO-468)", () => {
  it("opens from its sidebar row and its name in the table", async () => {
    await boot(listOf(2, [bot("b1", "Atlas"), bot("b2", "Argus")]));
    render(<Screen />);
    const [first, second] = await waitFor(() => {
      const rows = sidebar().getAllByTestId("bot-row");
      expect(rows).toHaveLength(2);
      return rows;
    });
    fireEvent.click(first);
    expect([getSessionStore().view, getSessionStore().selectedBotId]).toEqual(["bot", first.dataset.bot]);
    expect(first.getAttribute("aria-current")).toBe("page");
    act(() => showBotsTeam());
    const open = main().getAllByTestId("bot-open");
    fireEvent.click(open[1]);
    expect([getSessionStore().view, getSessionStore().selectedBotId]).toEqual(["bot", second.dataset.bot]);
  });
});

describe("Bots: states (PRO-467 review)", () => {
  it("says it is reading until the list arrives, with no counts or cards", async () => {
    mocks.api.list.mockReturnValue(new Promise(() => {}));
    void bootBots();
    act(() => showBotsTeam());
    render(<Screen />);
    expect(main().getByTestId("bots-reading")).toBeTruthy();
    expect(main().queryByTestId("bots-status-strip")).toBeNull();
    expect(main().queryByTestId("bots-list")).toBeNull();
    expect(main().queryByText("Hire your first bot")).toBeNull();
    expect(sidebar().queryByText(NO_BOTS_TEXT)).toBeNull();
  });

  it("on a failed read shows no counts or cards and offers Retry, which reads again", async () => {
    await boot(new Error("store is locked"));
    render(<Screen />);
    expect(main().queryByTestId("bots-status-strip")).toBeNull();
    expect(main().queryByTestId("bots-list")).toBeNull();
    mocks.api.list.mockResolvedValue(listOf(3, [bot("a", "Atlas")]));
    fireEvent.click(main().getByTestId("bots-retry"));
    await waitFor(() => expect(main().getAllByTestId("bot-card")).toHaveLength(1));
    expect(main().queryByRole("alert")).toBeNull();
  });

  it("counts records this version cannot read alongside the ones it can, the same in the sidebar and the status strip", async () => {
    await boot(listOf(2, [bot("a", "Atlas"), bot("i", "Iris", { reportsTo: "hidden-lead" })], 2));
    render(<Screen />);
    expect(screen.getByTestId("bots-sidebar-section").querySelector("[data-list-name]")?.nextElementSibling?.textContent).toBe("4");
    const strip = main().getByTestId("bots-status-strip").textContent;
    expect(strip).toContain("4 bots");
    expect(strip).toContain("2 cannot be read by this version");
    expect(sidebar().getAllByTestId("bot-row")).toHaveLength(2);
    // Its lead may be one of the records that cannot be read: it is not called removed.
    const iris = main().getAllByTestId("bot-card")[1];
    expect(iris.textContent).toMatch(/A bot this version can't read/);
    expect(iris.textContent).not.toMatch(/A removed bot/);
  });

  it("a folded section still says that records cannot be read, and why the list failed", async () => {
    await boot(listOf(2, [bot("a", "Atlas")], 1));
    render(<Screen />);
    fireEvent.click(sidebar().getByRole("button", { name: "Bots", expanded: true }));
    expect(sidebar().queryAllByTestId("bot-row")).toHaveLength(0);
    expect(sidebar().getByTestId("bots-sidebar-unreadable")).toBeTruthy();
    // The fold is kept: open it again for the tests after this one.
    fireEvent.click(sidebar().getByRole("button", { name: "Bots", expanded: false }));
  });

  it("names a lowered access level, an unknown place and an unknown wake as themselves", async () => {
    const { wakeLabel } = await import("./botLabels");
    expect(wakeLabel({ kind: "calendar" } as never)).toBe("calendar");
    await boot(listOf(2, [bot("a", "Atlas", { access: "readReport", runsOn: "otherMac" })]));
    render(<Screen />);
    expect(main().getByTestId("bot-role-line").textContent).toBe("CTO · Read and report");
    expect(main().getByTestId("bot-card").textContent).toMatch(/otherMac/);
  });
});

describe("Bots: the switch and the shortcut", () => {
  function Bounce() {
    useLeaveBotsWhenOff();
    return null;
  }

  it("leaves the Bots page for the welcome screen when the switch goes off, not before the switches are read", () => {
    act(() => showBotsTeam());
    mocks.switches = null;
    const { rerender } = render(<Bounce />);
    expect(getSessionStore().view).toBe("bots");
    mocks.switches = { bots: false };
    act(() => rerender(<Bounce key="off" />));
    expect(getSessionStore().view).toBe("welcome");
    // Any other page is left alone.
    act(() => openAgents());
    rerender(<Bounce key="again" />);
    expect(getSessionStore().view).toBe("agents");
  });

  it("with the switch off, ⇧⌘J belongs to nothing: another action can take it and keeps it", () => {
    const action = { id: "app.home" } as const;
    expect(conflictOf("mod+shift+j", action.id)?.id).toBe("app.bots");
    mocks.switches = { bots: false };
    expect(conflictOf("mod+shift+j", action.id)).toBeNull();
    const keymap = resolveKeymap({ "app.home": ["mod+shift+j"] });
    expect(keymap["app.home"]).toEqual(["mod+shift+j"]);
    expect(keymap["app.bots"]).toEqual([]);
  });

  it("Pause all has ⌥⇧⌘P, which nothing else holds (⇧⌘P is the markdown preview's), and frees it with the switch off", () => {
    const keymap = resolveKeymap({});
    expect(keymap["app.pauseAllBots"]).toEqual(["mod+alt+shift+p"]);
    expect(keymap["files.togglePreview"]).toContain("mod+shift+p");
    expect(conflictOf("mod+alt+shift+p", "app.home")?.id).toBe("app.pauseAllBots");
    mocks.switches = { bots: false };
    expect(conflictOf("mod+alt+shift+p", "app.home")).toBeNull();
  });
});

describe("Bots: hiring (V2.1 Quick Hire)", () => {
  it("shows live @slug preview, pre-selects recommendedAccess, passes access to createBot, and opens the new bot directly", async () => {
    await boot(listOf(0, []));
    mocks.api.create.mockResolvedValue(bot("b2", "Argus Prime", { roleTemplateId: "security-auditor", roleTitle: "Security auditor", access: "readReport" }));
    act(() => showHireBot("security-auditor"));
    render(<Screen />);
    await waitFor(() => expect(main().getByRole("heading", { name: "Security auditor" })).toBeTruthy());
    // What it does comes from the role's own text; duties show static Starts off chips (no disabled switches).
    expect(main().getByText("First thing for Security auditor.")).toBeTruthy();
    expect(main().queryByText("Not listed.")).toBeNull();
    expect(main().queryAllByRole("switch")).toHaveLength(0);
    expect(main().getByText("Starts off")).toBeTruthy();
    // Security auditor pre-selects Read & report recommendedAccess!
    expect(main().getByTestId("bots-hire-access-readReport").getAttribute("aria-checked")).toBe("true");
    expect(main().getByTestId("bots-hire-access-full").getAttribute("aria-checked")).toBe("false");
    expect(main().queryByText(/More options/i)).toBeNull();

    const submit = main().getByTestId("bots-hire-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    const form = main().getByTestId("bots-hire-form");
    expect(within(form).getAllByRole("textbox")).toHaveLength(1);
    fireEvent.change(main().getByTestId("bots-hire-name"), { target: { value: "  Argus Prime " } });
    expect(main().getByTestId("bots-hire-slug").textContent).toBe("@argus-prime");
    expect(submit.textContent).toMatch(/Hire Argus Prime/);
    fireEvent.click(submit);
    await waitFor(() => expect(mocks.api.create).toHaveBeenCalledWith("security-auditor", "Argus Prime", { access: "readReport" }));
    await waitFor(() => expect([getSessionStore().view, getSessionStore().selectedBotId]).toEqual(["bot", "b2"]));
    expect(sidebar().getByRole("button", { name: /Argus Prime, Security auditor/ })).toBeTruthy();
  });

  it("keeps the name and says why when hiring is refused", async () => {
    await boot(listOf(0, []));
    mocks.api.create.mockRejectedValue("A bot named Argus already exists.");
    act(() => showHireBot("watcher"));
    render(<Screen />);
    const input = await main().findByTestId("bots-hire-name");
    fireEvent.change(input, { target: { value: "Argus" } });
    fireEvent.click(main().getByTestId("bots-hire-submit"));
    expect((await main().findByRole("alert")).textContent).toMatch(/already exists/);
    expect((input as HTMLInputElement).value).toBe("Argus");
    expect(main().getByTestId("bots-hire-page")).toBeTruthy();
  });

  it("offers Restart runtime when the runtime cannot confirm a hire, as pairing does", async () => {
    await boot(listOf(0, []));
    mocks.api.create.mockRejectedValue("runtime_restart_required:e1: The TerminalX runtime that is running was not started by this window, so it cannot confirm that you asked. Restarting stops what it runs: Atlas's chat.");
    act(() => showHireBot("watcher"));
    render(<Screen />);
    fireEvent.change(await main().findByTestId("bots-hire-name"), { target: { value: "Argus" } });
    fireEvent.click(main().getByTestId("bots-hire-submit"));
    const alert = await main().findByRole("alert");
    expect(alert.textContent).toMatch(/cannot confirm that you asked/);
    expect(alert.textContent).not.toMatch(/runtime_restart_required/);
    expect(main().getByRole("button", { name: /Restart runtime/ })).toBeTruthy();
  });

  it("focuses the name, lets the user override access tier, and updates recommendedAccess when changing roles while keeping the name", async () => {
    await boot(listOf(0, []));
    act(() => showHireBot("watcher"));
    render(<Screen />);
    const input = (await main().findByTestId("bots-hire-name")) as HTMLInputElement;
    expect(document.activeElement).toBe(input);
    const defaults = main().getByTestId("bots-hire-defaults").textContent;
    expect(defaults).toMatch(/Works inPersonal/);
    expect(defaults).toMatch(/AccessFull access/);
    expect(main().getByTestId("bots-hire-access-full").getAttribute("aria-checked")).toBe("true");
    fireEvent.change(input, { target: { value: "Argus" } });
    fireEvent.click(main().getByTestId("bots-hire-access-askOutward"));
    expect(main().getByTestId("bots-hire-access-askOutward").getAttribute("aria-checked")).toBe("true");
    // Switching to security-auditor updates recommendedAccess to readReport while keeping the typed name.
    fireEvent.click(main().getAllByTestId("bots-hire-role").find((row) => row.dataset.role === "security-auditor")!);
    await waitFor(() => expect(main().getByRole("heading", { name: "Security auditor" })).toBeTruthy());
    expect((main().getByTestId("bots-hire-name") as HTMLInputElement).value).toBe("Argus");
    expect(main().getByTestId("bots-hire-access-readReport").getAttribute("aria-checked")).toBe("true");
  });

  it("does not take the person to the bot when they went elsewhere while the hire ran", async () => {
    await boot(listOf(0, []));
    let answer!: (value: Bot) => void;
    mocks.api.create.mockReturnValue(new Promise<Bot>((resolve) => (answer = resolve)));
    act(() => showHireBot("watcher"));
    render(<Screen />);
    fireEvent.change(await main().findByTestId("bots-hire-name"), { target: { value: "Argus" } });
    fireEvent.click(main().getByTestId("bots-hire-submit"));
    await waitFor(() => expect(mocks.api.create).toHaveBeenCalled());
    act(() => openAgents());
    await act(async () => answer(bot("b2", "Argus")));
    expect(getSessionStore().view).toBe("agents");
  });

  it("back button returns to the Bots team list and focuses its heading", async () => {
    await boot(listOf(1, [bot("1", "Atlas")]));
    act(() => showHireBot("watcher"));
    render(<Screen />);
    fireEvent.click(await main().findByTestId("bots-hire-back"));
    await waitFor(() => expect(document.activeElement).toBe(main().getByRole("heading", { name: "Bots", level: 1 })));
  });

  it("groups the roles, putting one this build does not place under Other, and filters them", async () => {
    expect(groupRoles(TEMPLATES).map((group) => [group.label, group.templates.map((value) => value.id)])).toEqual([
      ["Lead", ["cto"]],
      ["Guard", ["security-auditor", "watcher"]],
      ["Other", ["mystery"]],
    ]);
    await boot(listOf(0, []));
    act(() => showHireBot());
    render(<Screen />);
    await waitFor(() => expect(main().getAllByTestId("bots-hire-role")).toHaveLength(4));
    fireEvent.change(main().getByRole("textbox", { name: "Search roles" }), { target: { value: "secur" } });
    expect(main().getAllByTestId("bots-hire-role").map((row) => row.dataset.role)).toEqual(["security-auditor"]);
  });

  it("the sidebar's + opens the New bot modal, and Skip hides the empty Bots section", async () => {
    await boot(listOf(1, [bot("1", "Atlas")]));
    act(() => showBotsTeam());
    render(<Screen />);
    fireEvent.click(sidebar().getByRole("button", { name: "New Bot" }));
    // The modal covers the whole window, so it is drawn outside the main pane.
    expect(await screen.findByTestId("new-bot-modal")).toBeTruthy();

    cleanup();
    resetBotsForTests();
    await boot(listOf(2, []));
    render(<Screen />);
    expect(sidebar().getByTestId("bots-sidebar-empty-hire").textContent).toContain("New Bot");
    fireEvent.click(sidebar().getByTestId("bots-sidebar-skip"));
    expect(sidebar().queryByTestId("bots-sidebar-section")).toBeNull();
  });
});

describe("Bots: V2.1 flat bot cards, Team Brief drawer & live spend (45.04)", () => {
  const atlas = bot("a", "Atlas");
  const iris = bot("i", "Iris", { roleTemplateId: "ux-designer", roleTitle: "UX designer", reportsTo: "a", worksIn: ["personal", "org-1"] });
  const ghost = bot("g", "Ghost", { roleTemplateId: "from-the-future", roleTitle: "Future role", reportsTo: "gone", runsOn: "cloudWorkspace", worksIn: [], paused: { at: "2026-11-20T11:00:00Z", by: "owner" } });

  it.each([["cards", undefined], ["paused list", { at: "2026-11-20T11:00:00Z", by: "owner" as const }]])("tells organizations with the same name apart on the %s", async (_where, paused) => {
    mocks.organizations = [{ id: "org-1", name: "Demo", slug: "demo", role: "member" }, { id: "org-2", name: "Demo", slug: "demo-2", role: "member" }];
    await boot(listOf(4, [bot("a", "Atlas", { worksIn: ["org-1"], paused }), bot("i", "Iris", { worksIn: ["org-2"], paused })]));
    render(<Screen />);
    expect(main().getByText("Demo · demo")).toBeTruthy();
    expect(main().getByText("Demo · demo-2")).toBeTruthy();
  });

  it("renders clean single-column bot cards with live spend, hides empty NeedsYou bar, and wires Setup to openBotInspector", async () => {
    mocks.api.spentToday.mockImplementation(async (id: string) => ({ usd: id === "a" ? 0.94 : id === "i" ? 1.56 : 0, day: "2026-11-20" }));
    await boot(listOf(4, [atlas, iris, ghost]));
    render(<Screen />);
    const cards = main().getAllByTestId("bot-card");
    expect(cards.map((card) => card.dataset.bot)).toEqual(["a", "i", "g"]);
    // Inbox zero: NeedsYouQueue is completely hidden when 0 questions.
    expect(main().queryByTestId("bots-needs-you")).toBeNull();
    // Status strip shows live team count and live fleet spend (no hardcoded "—").
    await waitFor(() => expect(main().getByTestId("bots-fleet-spend").textContent).toBe("$2.50 today"));
    expect(main().getByTestId("bots-status-strip").textContent).toContain("3 bots");
    expect(main().getByTestId("bots-status-strip").textContent).toContain("2 active");
    expect(main().getByTestId("bots-status-strip").textContent).toContain("1 paused");

    // Card 0 (Atlas): live spend, place, duties count, worksIn
    expect(cards[0].textContent).toContain("Atlas");
    expect(cards[0].textContent).toContain("CTO");
    expect(within(cards[0]).getByTestId("bot-doing-now").textContent).toBe("Quiet");
    expect(within(cards[0]).getByTestId("bot-spend-today").textContent).toBe("$0.94 today");
    expect(within(cards[0]).getByTestId("bot-works-in").textContent).toBe("Personal");

    // Card 1 (Iris): reports to Atlas
    expect(within(cards[1]).getByTestId("bot-reports-to").textContent).toBe("reports to Atlas");
    expect(within(cards[1]).getByTestId("bot-spend-today").textContent).toBe("$1.56 today");

    // Card 2 (Ghost): paused, unknown place & removed lead shown plainly
    expect(cards[2].dataset.paused).toBe("true");
    expect(within(cards[2]).getByTestId("bot-avatar-paused")).toBeTruthy();
    expect(cards[2].textContent).toContain("cloudWorkspace");
    expect(within(cards[2]).getByTestId("bot-reports-to").textContent).toBe("reports to A removed bot");
    expect(within(cards[2]).getByTestId("bot-works-in").textContent).toBe("Wherever you give it work");

    // Setup icon button opens BotView inspector on setup tab.
    fireEvent.click(within(cards[0]).getByTestId("bot-setup-open"));
    expect(getBotInspectorRequest()).toMatchObject({ botId: "a", tab: "setup" });
    expect([getSessionStore().view, getSessionStore().selectedBotId]).toEqual(["bot", "a"]);

    expect(sidebar().getAllByTestId("bot-row")).toHaveLength(3);
    expect(sidebar().getByRole("button", { name: /Ghost, Future role, Paused, runs on cloudWorkspace/ })).toBeTruthy();
  });

  it("Team Brief button opens and closes the right slide-over TeamBriefEditor drawer on BotsView", async () => {
    await boot(listOf(1, [atlas]));
    render(<Screen />);
    expect(main().queryByTestId("bots-team-brief-drawer")).toBeNull();
    fireEvent.click(main().getByTestId("bots-team-brief-open"));
    expect(main().getByTestId("bots-team-brief-drawer")).toBeTruthy();
    expect(main().getByTestId("bot-team-brief")).toBeTruthy();
    fireEvent.click(main().getByTestId("bots-team-brief-close"));
    expect(main().queryByTestId("bots-team-brief-drawer")).toBeNull();
  });

  it("a Hand-offs button beside Calendar opens the Hand-offs page, and its Bots goes back to the team (PRO-540)", async () => {
    await boot(listOf(1, [bot("1", "Atlas")]));
    render(<Screen />);
    const calendar = await main().findByTestId("bots-calendar");
    const handoffs = main().getByTestId("bots-handoffs-open");
    expect(calendar.nextElementSibling).toBe(handoffs);
    expect(handoffs.textContent?.trim()).toBe("Hand-offs");
    fireEvent.click(handoffs);
    expect(getBotsPage()).toEqual({ page: "handoffs" });
    expect(main().getByTestId("bots-handoffs")).toBeTruthy();
    expect(main().getByRole("heading", { name: "Hand-offs" })).toBeTruthy();
    expect(main().queryByTestId("bots-team")).toBeNull();
    fireEvent.click(main().getByTestId("bots-handoffs-back"));
    expect(main().getByTestId("bots-team")).toBeTruthy();
  });

  it("Pause all pauses every bot and then offers Resume all", async () => {
    await boot(listOf(4, [atlas, iris]));
    const pausedAt = { at: "2026-11-20T12:00:00Z", by: "owner" };
    mocks.api.pauseAll.mockResolvedValue(listOf(5, [{ ...atlas, paused: pausedAt }, { ...iris, paused: pausedAt }]));
    mocks.api.resumeAll.mockResolvedValue(listOf(6, [atlas, iris]));
    render(<Screen />);
    // The call and the store update it makes settle inside `act`, so nothing waits on waitFor's one second, which a
    // loaded machine can take to render the paused page (PRO-492).
    await act(async () => {
      fireEvent.click(main().getByTestId("bots-pause-all"));
    });
    expect(main().getByTestId("bots-all-paused")).toBeTruthy();
    expect(mocks.api.pauseAll).toHaveBeenCalledWith("app");
    // Every bot paused: the paused page (23.12), a row per bot with its Resume.
    expect(main().getAllByTestId("bots-paused-was").map((cell) => cell.textContent?.trim())).toEqual(["Paused", "Paused"]);
    expect(main().getAllByTestId("bots-paused-resume")).toHaveLength(2);
    await act(async () => {
      fireEvent.click(main().getByTestId("bots-resume-all"));
    });
    expect(main().queryByTestId("bots-all-paused")).toBeNull();
    expect(main().getByTestId("bots-pause-all")).toBeTruthy();
  });

  it("shows a resume a bot asked for from the CLI on the team page and its sidebar row", async () => {
    const pausedAt = { at: "2026-11-20T12:00:00Z", by: "owner" };
    await boot(listOf(4, [{ ...atlas, paused: pausedAt, resumeRequest: { at: "2026-11-20T12:05:00Z", by: "cli" } }, { ...iris, paused: pausedAt }]));
    render(<Screen />);
    await waitFor(() => expect(main().getAllByTestId("bots-paused-was")).toHaveLength(2));
    expect(main().getAllByTestId("bots-paused-was").map((cell) => cell.textContent?.trim())).toEqual(["Paused · asks to resume", "Paused"]);
    expect(sidebar().getByRole("button", { name: /Atlas, .*, Paused · asks to resume, runs on/ })).toBeTruthy();
    expect(sidebar().getByRole("button", { name: /Iris, .*, Paused, runs on/ })).toBeTruthy();
  });

  it("all paused: the paused page says who paused them and when, what each holds, and resumes one or all (23.12)", async () => {
    const at = new Date(Date.now() - 18 * 60_000).toISOString();
    const paused = (was: string, extra = {}) => ({ at, by: "owner", from: "phone", stopped: { was, spent: { day: "2026-11-20", usd: 1 }, ...extra } });
    await boot(listOf(4, [{ ...atlas, paused: paused("was running 2 workers", { workers: 2 }) }, { ...iris, paused: paused("was quiet") }]));
    mocks.api.pauseHeld.mockResolvedValue({
      bots: [{ id: "a", inTurn: 0, needsYou: 0 }, { id: "i", inTurn: 0, needsYou: 0 }],
      entries: [
        { kind: "skipped", source: "duty", botId: "a", dutyId: "d1", name: "Stalled sessions and runs", at, count: 3 },
        { kind: "kept", source: "answer", botId: "i", number: 4, messageKind: "answer", at },
      ],
      errors: [],
    });
    mocks.api.spentToday.mockImplementation(async (id: string) => ({ usd: id === "a" ? 3.5 : 1, day: "2026-11-20" }));
    const { bootBotPause, noteBotsForPause, resetBotPauseForTests } = await import("@/lib/botPause");
    await bootBotPause();
    render(<Screen />);
    await act(async () => noteBotsForPause([{ ...atlas, paused: paused("") }]));
    try {
      await waitFor(() => expect(main().getAllByTestId("bots-held-entry")).toHaveLength(2));
      expect(main().getByText("Both bots are paused")).toBeTruthy();
      expect(main().getByTestId("bots-paused-by").textContent).toMatch(/^You paused them from your phone at \d\d:\d\d, 18 minutes ago\. Nothing runs on its own/);
      expect(main().getAllByTestId("bots-paused-was").map((cell) => cell.textContent)).toEqual(["Paused · was running 2 workers", "Paused · was quiet"]);
      expect(main().getAllByTestId("bots-paused-held").map((cell) => cell.textContent)).toEqual(["2 workers stopped after their current step · 3 checks skipped so far", "Your answer is kept and used on resume"]);
      expect(main().getAllByTestId("bots-held-entry").map((row) => row.dataset.kind)).toEqual(["skipped", "kept"]);
      await waitFor(() => expect(main().getAllByTestId("bots-stat").map((card) => card.textContent)).toEqual([
        "Working now02 workers stopped at a safe point",
        "Needs you0you can still answer; used on resume",
        "Held while paused43 checks skipped · 1 kept for resume",
        "Spent today$4.50$2.50 since the pause",
      ]));
      expect(sidebar().getByRole("button", { name: /Atlas, .*, Paused · 2 workers stopped, runs on/ })).toBeTruthy();
      expect(sidebar().getByRole("button", { name: /Iris, .*, Paused · your answer is kept, runs on/ })).toBeTruthy();

      mocks.api.resume.mockResolvedValue(iris);
      fireEvent.click(main().getByRole("button", { name: "Resume Iris" }));
      await waitFor(() => expect(mocks.api.resume).toHaveBeenCalledWith("i"));
      await waitFor(() => expect(main().queryByTestId("bots-paused")).toBeNull());
      // Some paused: the team again, with what the paused one holds under it.
      expect(main().getByTestId("bot-paused-held").textContent).toBe("2 workers stopped after their current step · 3 checks skipped so far");
      expect(main().getByText("Held while paused")).toBeTruthy();
    } finally {
      resetBotPauseForTests();
    }
  });

  it("pauses and resumes one bot from its card switch", async () => {
    // Two bots: pausing the only one would make every bot paused, and show the paused page instead of the list.
    await boot(listOf(4, [atlas, iris]));
    mocks.api.pause.mockResolvedValue({ ...atlas, paused: { at: "2026-11-20T12:00:00Z", by: "owner" } });
    render(<Screen />);
    fireEvent.click(main().getByRole("switch", { name: "Pause Atlas" }));
    await waitFor(() => expect(main().getAllByTestId("bot-card").map((card) => card.dataset.paused)).toEqual(["true", "false"]));
    expect(main().queryByTestId("bots-paused")).toBeNull();
    expect(mocks.api.pause).toHaveBeenCalledWith("a", "app");
    expect(main().getByRole("switch", { name: "Resume Atlas" })).toBeTruthy();
  });
});

describe("Bots: what a bot is doing, from its sessions (PRO-515)", () => {
  const atlas = bot("a", "Atlas");
  const iris = bot("i", "Iris", { roleTemplateId: "ux-designer", roleTitle: "UX designer" });
  const session = (id: string, title: string, status: TabStatus, extra: Partial<SessionEntry> = {}): SessionEntry => ({
    id, title, kind: "quick", projectPath: "/bots/a", cwd: "/bots/a", worktreeRemoved: false, archived: false, created: "2026-11-22T10:00:00Z", modified: "2026-11-22T10:00:00Z",
    tabs: [{ id: `${id}-t`, title: "Claude", harness: "claude", permissionMode: "bypassPermissions", status, created: "2026-11-22T10:00:00Z", modified: "2026-11-22T10:00:00Z" }],
    ...extra,
  } as SessionEntry);
  const seeded: string[] = [];
  const seed = (...sessions: SessionEntry[]) => act(() => {
    for (const entry of sessions) {
      seeded.push(entry.id);
      upsertSession(entry);
    }
  });
  afterEach(() => {
    removeSessions(seeded.splice(0));
  });
  const row = (id: string) => sidebar().getAllByTestId("bot-row").find((el) => el.dataset.bot === id)!;
  const sidebarStatus = (id: string) => within(row(id)).getByTestId("bot-row-status");
  const doingNow = (id: string) => within(main().getAllByTestId("bot-card").find((el) => el.dataset.bot === id)!).getByTestId("bot-doing-now");

  it("a bot with a running session says it is working, and on what, in the sidebar and in Doing now; one without stays Quiet", async () => {
    await boot(listOf(2, [atlas, iris]));
    seed(session("home-a", "Home chat", "in_progress", { bot: { id: "a", home: true } }), session("home-i", "Home chat", "idle", { bot: { id: "i", home: true } }));
    render(<Screen />);
    expect(sidebarStatus("a").textContent).toBe("Working · Home chat");
    expect(sidebarStatus("a").dataset.doing).toBe("working");
    expect(doingNow("a").textContent?.trim()).toBe("Working · Home chat");
    expect(doingNow("a").dataset.doing).toBe("working");
    expect(doingNow("a").className).toContain("text-info");
    expect(sidebar().getByRole("button", { name: /Atlas, CTO, Working · Home chat, runs on This computer/ })).toBeTruthy();
    // Live last active metadata is shown from botLastActive instead of hardcoded "—".
    const atlasCard = main().getAllByTestId("bot-card").find((el) => el.dataset.bot === "a")!;
    expect(within(atlasCard).getByTestId("bot-last-active").textContent).toMatch(/^active /);
    // Iris has a chat, and nothing of hers is in a turn.
    expect(sidebarStatus("i").textContent).toBe("Quiet");
    expect(doingNow("i").textContent?.trim()).toBe("Quiet");
    expect(doingNow("i").dataset.doing).toBe("quiet");
    expect(doingNow("i").className).toContain("text-faint");
  });

  it("follows the session as its turn starts and ends, with no reload", async () => {
    await boot(listOf(2, [atlas, iris]));
    seed(session("home-a", "Home chat", "idle", { bot: { id: "a", home: true } }));
    render(<Screen />);
    expect(sidebarStatus("a").textContent).toBe("Quiet");
    expect(doingNow("a").textContent?.trim()).toBe("Quiet");
    act(() => patchTab("home-a", "home-a-t", { status: "in_progress" }));
    expect(sidebarStatus("a").textContent).toBe("Working · Home chat");
    expect(doingNow("a").textContent?.trim()).toBe("Working · Home chat");
    act(() => patchTab("home-a", "home-a-t", { status: "completed" }));
    expect(sidebarStatus("a").textContent).toBe("Quiet");
    expect(doingNow("a").textContent?.trim()).toBe("Quiet");
    expect(mocks.api.list).toHaveBeenCalledTimes(1);
  });

  it("counts a duty's run, a hand-off's chat, a run's lead and its workers as the bot's, and nobody else's sessions", async () => {
    await boot(listOf(2, [atlas, iris]));
    seed(
      // A duty's run of Atlas's, and a run he leads with two workers: sessions his chats started.
      session("duty", "Stalled sessions and runs", "in_progress", { bot: { id: "a" }, botDuty: { id: "auto-1" } }),
      session("lead", "Phase 2: restarting blocked runs", "in_progress", { bot: { id: "a" } }),
      session("w1", "Piece 1", "in_progress", { botStarted: { id: "a" }, runWorker: true }),
      session("w2", "Piece 2", "in_progress", { botStarted: { id: "a" }, runWorker: true }),
      // Not a bot's: an ordinary session at work changes no bot's line.
      session("plain", "Fix the login page", "in_progress"),
      // Iris's hand-off chat, archived while in a turn as the index last said: not counted.
      session("gone", "Hand-off #3", "in_progress", { bot: { id: "i" }, archived: true }),
    );
    render(<Screen />);
    expect(sidebarStatus("a").textContent).toBe("Working · Stalled sessions and runs · 2 workers");
    expect(doingNow("a").textContent?.trim()).toBe("Working · Stalled sessions and runs · 2 workers");
    expect(doingNow("i").textContent?.trim()).toBe("Quiet");
    // The duty's run ends: the run he leads is what he is on.
    act(() => patchTab("duty", "duty-t", { status: "completed" }));
    expect(doingNow("a").textContent?.trim()).toBe("Working · Phase 2: restarting blocked runs · 2 workers");
    // Only workers left at work.
    act(() => patchTab("lead", "lead-t", { status: "completed" }));
    act(() => patchTab("w1", "w1-t", { status: "completed" }));
    expect(sidebarStatus("a").textContent).toBe("Working · 1 worker");
    // Iris's hand-off chat, in a turn: hers.
    seed(session("handoff", "Hand-off #4 from Atlas", "in_progress", { bot: { id: "i" } }));
    expect(doingNow("i").textContent?.trim()).toBe("Working · Hand-off #4 from Atlas");
  });

  it("a session stopped on the person says it waits for them, and working wins over waiting", async () => {
    await boot(listOf(2, [atlas, iris]));
    seed(session("ask", "Review #12", "waiting", { bot: { id: "a" } }));
    render(<Screen />);
    expect(sidebarStatus("a").textContent).toBe("Waiting for you · Review #12");
    expect(doingNow("a").dataset.doing).toBe("waiting");
    expect(doingNow("a").className).toContain("text-warning");
    seed(session("busy", "Chat with Atlas", "in_progress", { bot: { id: "a" } }));
    expect(doingNow("a").textContent?.trim()).toBe("Working · Chat with Atlas");
    expect(doingNow("a").className).toContain("text-info");
  });

  it("a paused bot keeps its paused lines whatever its sessions say", async () => {
    const pausedAt = { at: "2026-11-20T12:00:00Z", by: "owner" };
    await boot(listOf(2, [{ ...atlas, paused: pausedAt, resumeRequest: { at: "2026-11-20T12:05:00Z", by: "cli" } }, { ...iris, paused: pausedAt }, bot("s", "Sentry")]));
    seed(session("home-a", "Home chat", "in_progress", { bot: { id: "a", home: true } }), session("home-i", "Home chat", "in_progress", { bot: { id: "i", home: true } }));
    render(<Screen />);
    expect(sidebarStatus("a").textContent).toBe("Paused · asks to resume");
    expect(sidebarStatus("i").textContent).toBe("Paused");
    expect(doingNow("a").textContent?.trim()).toBe("Paused · asks to resume");
    expect(doingNow("i").textContent?.trim()).toBe("Paused");
    expect(doingNow("s").textContent?.trim()).toBe("Quiet");
  });
});

describe("Bots: NeedsYouQueue slim Inbox-Zero bar", () => {
  it("hides completely when 0 items exist, and collapses overflow > 1 in slim mode with Open chat CTA", async () => {
    const { NeedsYouQueue } = await import("./NeedsYouQueue");
    const atlas = bot("a", "Atlas");
    const { rerender } = render(<TooltipProvider><NeedsYouQueue bots={[atlas]} needs={{ entries: [], counts: [] }} slim /></TooltipProvider>);
    expect(screen.queryByTestId("bots-needs-you")).toBeNull();

    const now = new Date().toISOString();
    const item = (number: number, text: string) => ({
      kind: "item" as const,
      botId: "a",
      at: now,
      item: {
        number,
        title: `Task ${number}`,
        state: "needsYou" as const,
        askedBy: "owner",
        addedBy: "a",
        spentUsd: 0,
        created: now,
        modified: now,
        question: { id: `q-${number}`, text, answers: ["Skip", "Proceed"], recommended: 1, asked: now },
      },
    });
    rerender(
      <TooltipProvider>
        <NeedsYouQueue bots={[atlas]} needs={{ entries: [item(1, "Ship build?"), item(2, "Tag release?")], counts: [] }} slim />
      </TooltipProvider>,
    );
    expect(screen.getAllByTestId("needs-you-row")).toHaveLength(1);
    expect(screen.getByTestId("needs-you-open").textContent).toBe("Open chat →");
    const expand = screen.getByTestId("bots-needs-you-expand");
    expect(expand.textContent).toContain("+1 more");
    fireEvent.click(expand);
    expect(screen.getAllByTestId("needs-you-row")).toHaveLength(2);
    expect(screen.getByTestId("bots-needs-you-expand").textContent).toContain("Show less");
  });
});

describe("Bots: labels", () => {
  it("reads What it does from the role's text, resolves org names, previews slugs, and names an unknown access level plainly", () => {
    expect(roleDuties(TEMPLATES[0].role)).toEqual(["First thing for CTO.", "Second thing."]);
    expect(roleDuties("No headings here")).toEqual([]);
    expect(accessLabel("full")).toBe("Full access");
    expect(accessLabel("ownerOnly")).toBe("ownerOnly (acts as Read and report)");
    expect(worksInLabel(["personal", "org-1"], [{ id: "org-1", name: "Acme Corp" }])).toBe("Personal, Acme Corp");
    expect(worksInLabel(["personal", "org-unknown"], [{ id: "org-1", name: "Acme Corp" }])).toBe("Personal, org-unknown");
    expect(botSlugPreview("Atlas Prime!")).toBe("atlas-prime");
    expect(botSlugPreview("   ")).toBe("bot");
  });
});

describe("Bots: the destination (PRO-467)", () => {
  const destinations = async () => {
    const { AppDestinations } = await import("@/components/layout/ProjectRail");
    const noop = () => {};
    render(<TooltipProvider><AppDestinations onOpenHome={noop} onNewSession={noop} onSearch={noop} onOpenIssues={noop} onOpenAgents={noop} onOpenAutomations={noop} /></TooltipProvider>);
    return screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"));
  };

  it("does not duplicate Bots above Automations in top destinations", async () => {
    const labels = await destinations();
    expect(labels).not.toContain("Bots");
    expect(labels).toContain("Automations");
  });
});
