import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectNoAutocorrect } from "@/test/autocorrect";
import type { Bot, BotRoleTemplate } from "@/types/bots";
import type { PlaceChoice } from "./useBotPlace";

vi.mock("@/icons", () =>
  new Proxy(
    {},
    {
      has: () => true,
      get: (_, prop) =>
        prop === "then" || typeof prop === "symbol"
          ? undefined
          : prop === "__esModule"
            ? true
            : (props: Record<string, unknown>) => <svg {...props} />,
    },
  ),
);

const mocks = vi.hoisted(() => ({
  createBot: vi.fn(),
  loadBotTemplates: vi.fn(),
  moveBot: vi.fn(),
  openLocalProject: vi.fn(),
  reconnectMachine: vi.fn(),
  openBot: vi.fn(),
  bots: [] as Bot[],
  templates: null as BotRoleTemplate[] | null,
  cloudChoices: [] as PlaceChoice[],
  machineChoices: [] as PlaceChoice[],
  projects: [
    { name: "alpha", path: "/repos/alpha" },
    { name: "beta-api", path: "/repos/beta-api" },
  ],
  harnesses: [
    { id: "claude", name: "Claude Code" },
    { id: "codex", name: "Codex" },
    { id: "antigravity", name: "Antigravity" },
  ],
  models: [
    { harness: "claude", id: "claude-opus-4-6", label: "Claude Opus 4.6", efforts: ["low", "medium", "high", "max"] },
    { harness: "claude", id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", efforts: ["low", "medium", "high"] },
    { harness: "claude", id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
    { harness: "claude", id: "claude-model-4", label: "Claude 4" },
    { harness: "claude", id: "claude-model-5", label: "Claude 5" },
    { harness: "claude", id: "claude-model-6", label: "Claude 6" },
    { harness: "claude", id: "claude-model-7", label: "Claude 7" },
    { harness: "claude", id: "claude-model-8", label: "Claude 8" },
    { harness: "claude", id: "claude-model-9", label: "Claude 9" },
    { harness: "codex", id: "gpt-5.4", label: "GPT-5.4", efforts: ["low", "medium", "high", "xhigh"] },
    { harness: "antigravity", id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", efforts: ["low", "medium", "high"] },
  ],
}));

vi.mock("@/lib/bots", () => ({
  createBot: (...args: unknown[]) => mocks.createBot(...args),
  loadBotTemplates: (...args: unknown[]) => mocks.loadBotTemplates(...args),
  useBotStore: () => ({
    loaded: true,
    bots: mocks.bots,
    revision: 1,
    unreadable: 0,
    error: null,
    templates: mocks.templates,
  }),
}));

vi.mock("@/lib/botMove", () => ({
  moveBot: (...args: unknown[]) => mocks.moveBot(...args),
}));

vi.mock("@/lib/projectStart", () => ({
  openLocalProject: (...args: unknown[]) => mocks.openLocalProject(...args),
}));

vi.mock("@/lib/machineConnections", () => ({
  reconnectMachine: (...args: unknown[]) => mocks.reconnectMachine(...args),
}));

vi.mock("@/lib/models", () => ({
  EFFORT_LABEL: { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Max" },
  prettyModelId: (id: string) => id,
  useModels: () => mocks.models,
}));

vi.mock("@/lib/sessions", () => ({
  openBot: (...args: unknown[]) => mocks.openBot(...args),
  useSessionStore: () => ({
    harnesses: mocks.harnesses,
    projects: mocks.projects,
  }),
}));

vi.mock("./useBotPlace", () => ({
  useCloudChoices: () => mocks.cloudChoices,
  useMachineChoices: () => mocks.machineChoices,
}));

const { NewBotModal } = await import("./NewBotModal");
const { accessLabel } = await import("./botLabels");
const { readBotPrefs } = await import("@/lib/botPrefs");
const { resetBotAvatarsForTests } = await import("./BotMascotAvatar");

const TEMPLATES: BotRoleTemplate[] = [
  {
    id: "cto",
    title: "CTO",
    description: "Leads architecture, reviews plans, and coordinates bots.",
    role: "# CTO\n\n## What you do\n\n- Review technical plans.\n- Coordinate multi-bot work.\n",
    skills: ["terminalx-cli", "terminalx-orchestrator"],
    duties: [
      {
        id: "status-report",
        title: "Status report",
        description: "Weekday summary",
        wake: { kind: "schedule", cron: "0 9 * * 1-5" },
        enabled: false,
      },
    ],
    recommendedAccess: "full",
  },
  {
    id: "security-auditor",
    title: "Security auditor",
    description: "Audits pull requests and dependencies for vulnerabilities.",
    role: "# Security auditor\n\n## What you do\n\n- Audit PRs for security bugs.\n",
    skills: ["security-review"],
    duties: [
      {
        id: "audit-pr",
        title: "Audit pull requests",
        description: "Review PRs",
        wake: { kind: "github", event: "pull_request.opened" },
        enabled: false,
      },
    ],
    recommendedAccess: "readReport",
  },
];

function makeBot(id: string, name: string, extra: Partial<Bot> = {}): Bot {
  return {
    id,
    slug: name.toLowerCase().replace(/\s+/g, "-"),
    name,
    roleTitle: "CTO",
    roleTemplateId: "cto",
    harness: "claude",
    model: "",
    access: "full",
    runsOn: "thisMac",
    reportsTo: "owner",
    worksIn: ["personal"],
    created: "2026-12-21T10:00:00Z",
    modified: "2026-12-21T10:00:00Z",
    ...extra,
  };
}

beforeEach(() => {
  localStorage.clear();
  resetBotAvatarsForTests();
  mocks.createBot.mockReset();
  mocks.loadBotTemplates.mockReset();
  mocks.moveBot.mockReset();
  mocks.openLocalProject.mockReset();
  mocks.reconnectMachine.mockReset();
  mocks.openBot.mockReset();
  mocks.bots = [];
  mocks.templates = TEMPLATES;
  mocks.cloudChoices = [];
  mocks.machineChoices = [];
  mocks.loadBotTemplates.mockResolvedValue(TEMPLATES);
  mocks.reconnectMachine.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
});

describe("NewBotModal menus and functionality", () => {
  it("says that the roles could not be read, and reads them again", async () => {
    const roles = await mocks.loadBotTemplates();
    mocks.templates = null;
    mocks.loadBotTemplates.mockRejectedValueOnce(new Error("The roles file is damaged."));
    render(<NewBotModal open onClose={vi.fn()} />);
    const error = await screen.findByTestId("new-bot-roles-error");
    expect(error.textContent).toContain("The roles file is damaged. You can still say what it should do.");
    // Nothing to choose from: no way to an empty list.
    expect(screen.queryByTestId("new-bot-template-trigger")).toBeNull();
    mocks.loadBotTemplates.mockResolvedValue(roles);
    fireEvent.click(within(error).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(screen.queryByTestId("new-bot-roles-error")).toBeNull());
    expect(screen.getAllByTestId("new-bot-role").length).toBeGreaterThan(0);
  });

  it("supports picture carousel navigation, color swatches, and persists avatar config on create", async () => {
    const created = makeBot("b-avatar", "Nova");
    mocks.createBot.mockResolvedValue(created);
    const onCreated = vi.fn();
    const onClose = vi.fn();

    render(<NewBotModal open onClose={onClose} onCreated={onCreated} />);

    fireEvent.click(screen.getByTestId("new-bot-avatar-trigger"));
    expect(screen.getByTestId("new-bot-avatar-picker")).toBeTruthy();

    fireEvent.click(screen.getByTestId("new-bot-avatar-next"));
    fireEvent.click(screen.getByTestId("new-bot-color-mint"));
    fireEvent.click(screen.getByTestId("new-bot-avatar-current"));
    expect(screen.queryByTestId("new-bot-avatar-picker")).toBeNull();

    fireEvent.change(screen.getByTestId("new-bot-description"), { target: { value: "Water the plants" } });
    fireEvent.change(screen.getByTestId("bots-hire-name"), { target: { value: "Nova" } });
    fireEvent.click(screen.getByTestId("bots-hire-submit"));

    await waitFor(() => expect(mocks.createBot).toHaveBeenCalledTimes(1));
    expect(onCreated).toHaveBeenCalledWith(created);

    const saved = JSON.parse(localStorage.getItem("terminalx.bot.avatarConfig.v1") || "{}");
    expect(saved["b-avatar"]).toEqual({
      avatarId: "crab",
      color: "#b5e3d8",
      customImage: null,
    });
  });

  it("shows full model lists, Antigravity rail tab and Fast mode, with what it may do asked once in the dialog itself", async () => {
    const created = makeBot("b-agent", "Atlas", { harness: "claude", model: "claude-opus-4-6", access: "askOutward" });
    mocks.createBot.mockResolvedValue(created);

    render(<NewBotModal open onClose={vi.fn()} onCreated={vi.fn()} />);

    fireEvent.click(screen.getByTestId("new-bot-agent-trigger"));
    const menu = screen.getByTestId("new-bot-agent-menu");

    // Verifies all 9 Claude models are rendered (no 8-item truncation).
    expect(within(menu).getByTestId("new-bot-model-claude-claude-model-9")).toBeTruthy();

    // Antigravity tab works and lists its models.
    fireEvent.click(within(menu).getByTestId("new-bot-agent-tab-antigravity"));
    expect(within(menu).getByTestId("new-bot-model-antigravity-gemini-2.5-pro")).toBeTruthy();

    // Switch back to Claude, pick Opus + High effort + Fast mode .
    fireEvent.click(within(menu).getByTestId("new-bot-agent-tab-claude"));
    fireEvent.click(within(menu).getByTestId("new-bot-model-claude-claude-opus-4-6"));
    fireEvent.click(within(menu).getByTestId("new-bot-effort-high"));
    fireEvent.click(within(menu).getByRole("switch", { name: "Fast mode" }));

    fireEvent.click(screen.getByTestId("bots-hire-access-askOutward"));

    fireEvent.change(screen.getByTestId("new-bot-description"), { target: { value: "Water the plants" } });
    fireEvent.change(screen.getByTestId("bots-hire-name"), { target: { value: "Atlas" } });
    fireEvent.click(screen.getByTestId("bots-hire-submit"));

    await waitFor(() =>
      expect(mocks.createBot).toHaveBeenCalledWith("cto", "Atlas", {
        access: "askOutward",
        harness: "claude",
        model: "claude-opus-4-6",
        effort: "high",
        roleText: "# Atlas\n\n## What you do\n\nWater the plants\n",
      }),
    );
    expect(readBotPrefs("b-agent").fastMode).toBe(true);
  });

  it("groups ready vs unavailable hosts, supports reconnect, and moves newly created bot to selected remote host", async () => {
    mocks.machineChoices = [
      { place: { kind: "machine", key: "machine:m1", machineId: "m1" }, name: "Build Box" },
      { place: { kind: "machine", key: "machine:m2", machineId: "m2" }, name: "Offline Mac", unavailable: "Not connected" },
    ];
    mocks.cloudChoices = [
      { place: { kind: "cloud", key: "cloud:org1:ws1", orgId: "org1", workspaceId: "ws1" }, name: "Prod Cloud" },
    ];
    const created = makeBot("b-remote", "CloudBot");
    mocks.createBot.mockResolvedValue(created);
    mocks.moveBot.mockResolvedValue({ bot: { ...created, runsOn: "cloud:org1:ws1" }, notes: [] });
    const onManageHosts = vi.fn();
    const onCreated = vi.fn();

    render(<NewBotModal open onClose={vi.fn()} onCreated={onCreated} onManageHosts={onManageHosts} />);

    fireEvent.click(screen.getByTestId("new-bot-host-trigger"));
    const menu = screen.getByTestId("new-bot-host-menu");

    // Reconnect button for disconnected machine calls reconnectMachine without closing host menu.
    fireEvent.click(within(menu).getByTestId("new-bot-host-reconnect-m2"));
    expect(mocks.reconnectMachine).toHaveBeenCalledWith("m2");
    expect(screen.getByTestId("new-bot-host-menu")).toBeTruthy();

    // Select ready cloud host and create bot.
    fireEvent.click(within(menu).getByTestId("new-bot-host-option-cloud:org1:ws1"));
    expect(screen.queryByTestId("new-bot-host-menu")).toBeNull();

    fireEvent.change(screen.getByTestId("new-bot-description"), { target: { value: "Water the plants" } });
    fireEvent.change(screen.getByTestId("bots-hire-name"), { target: { value: "CloudBot" } });
    fireEvent.click(screen.getByTestId("bots-hire-submit"));

    await waitFor(() => expect(mocks.moveBot).toHaveBeenCalledTimes(1));
    expect(mocks.moveBot.mock.calls[0]?.[0]).toEqual(created);
    expect(mocks.moveBot.mock.calls[0]?.[1]).toEqual({
      kind: "cloud",
      key: "cloud:org1:ws1",
      orgId: "org1",
      workspaceId: "ws1",
    });
    expect(onCreated).toHaveBeenCalledWith({ ...created, runsOn: "cloud:org1:ws1" });
  });

  it("searches and links a project, supports Add project, and persists boundProject", async () => {
    const created = makeBot("b-proj", "RepoBot");
    mocks.createBot.mockResolvedValue(created);

    render(<NewBotModal open onClose={vi.fn()} onCreated={vi.fn()} onManageProjects={vi.fn()} />);

    fireEvent.click(screen.getByTestId("new-bot-link-project"));
    const menu = screen.getByTestId("new-bot-project-menu");
    const search = within(menu).getByTestId("new-bot-project-search");
    expectNoAutocorrect(search);
    fireEvent.change(search, { target: { value: "beta" } });
    expect(within(menu).queryByTestId("new-bot-project-option-alpha")).toBeNull();
    fireEvent.click(within(menu).getByTestId("new-bot-project-option-beta-api"));

    fireEvent.change(screen.getByTestId("new-bot-description"), { target: { value: "Water the plants" } });
    fireEvent.change(screen.getByTestId("bots-hire-name"), { target: { value: "RepoBot" } });
    fireEvent.click(screen.getByTestId("bots-hire-submit"));

    await waitFor(() => expect(mocks.createBot).toHaveBeenCalledTimes(1));
    expect(mocks.createBot.mock.calls[0]?.[2]?.roleText).toContain("beta-api");
    expect(readBotPrefs("b-proj").boundProject).toBe("/repos/beta-api");
  });

  it.each([
    ["new-bot-link-project", "new-bot-project-menu"],
    ["new-bot-host-trigger", "new-bot-host-menu"],
  ])("opens %s upwards near the bottom of the window", (trigger, menu) => {
    render(<NewBotModal open onClose={vi.fn()} onCreated={vi.fn()} onManageProjects={vi.fn()} />);
    const button = screen.getByTestId(trigger);
    button.getBoundingClientRect = () => new DOMRect(40, window.innerHeight - 80, 160, 30);
    fireEvent.click(button);
    const style = screen.getByTestId(menu).style;
    expect(style.top).toBe("");
    expect(style.bottom).toBe("86px");
    expect(style.maxHeight).toBe(`${window.innerHeight - 80 - 18}px`);
  });

  it("opens every role with what each does, filters them, and takes the picked one", async () => {
    render(<NewBotModal open onClose={vi.fn()} onCreated={vi.fn()} />);

    fireEvent.click(screen.getByTestId("new-bot-template-trigger"));
    const modal = screen.getByTestId("bot-templates-modal");

    fireEvent.click(within(modal).getByTestId("bot-templates-cat-guard"));
    expect(within(modal).queryByTestId("bot-template-row-cto")).toBeNull();
    fireEvent.click(within(modal).getByTestId("bot-template-row-security-auditor"));

    expect(within(modal).getByTestId("bot-template-detail").textContent).toContain("Audit pull requests");
    fireEvent.click(within(modal).getByTestId("bot-template-use"));

    expect(screen.queryByTestId("bot-templates-modal")).toBeNull();
    expect((screen.getByTestId("bots-hire-name") as HTMLInputElement).value).toBe("Security auditor");
    expect((screen.getByTestId("new-bot-description") as HTMLTextAreaElement).value).toContain("Audits pull requests");
    expect(screen.getByTestId("new-bot-applied-template").textContent).toContain("Security auditor");
  });

  it("offers duplicate-name suggestion and preserves typed input when templates load asynchronously", async () => {
    mocks.bots = [makeBot("existing-1", "Atlas")];
    mocks.templates = null;
    let resolveTemplates!: (list: BotRoleTemplate[]) => void;
    mocks.loadBotTemplates.mockReturnValue(
      new Promise<BotRoleTemplate[]>((resolve) => {
        resolveTemplates = resolve;
      }),
    );

    render(<NewBotModal open onClose={vi.fn()} onCreated={vi.fn()} />);

    const nameInput = screen.getByTestId("bots-hire-name") as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: "Atlas" } });

    expect(screen.getByTestId("new-bot-name-error").textContent).toContain("already exists");
    expect(screen.getByTestId("new-bot-name-suggestion").textContent).toContain("Use Atlas 2");

    // Templates finish loading asynchronously after the user has typed — input must NOT be wiped!
    await act(async () => {
      resolveTemplates(TEMPLATES);
    });
    expect(nameInput.value).toBe("Atlas");

    fireEvent.click(screen.getByTestId("new-bot-name-suggestion"));
    expect(nameInput.value).toBe("Atlas 2");
    expect(screen.queryByTestId("new-bot-name-error")).toBeNull();
  });

  const describeIt = (text: string) => fireEvent.change(screen.getByTestId("new-bot-description"), { target: { value: text } });
  const nameField = () => screen.getByTestId("bots-hire-name") as HTMLInputElement;
  const chosenAccess = () => screen.getAllByRole("radio").find((radio) => radio.getAttribute("aria-checked") === "true")?.dataset.testid;

  it("starts at the question, and suggests a role, a name and what it may do from the answer", async () => {
    vi.useFakeTimers();
    render(<NewBotModal open onClose={vi.fn()} />);
    act(() => { vi.advanceTimersByTime(50); });
    vi.useRealTimers();
    expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "What should it do?" }));
    expect(chosenAccess()).toBe("bots-hire-access-full");

    describeIt("Audit every dependency for security vulnerabilities");
    expect(screen.getByTestId("new-bot-applied-template").textContent).toContain("Sounds like a Security auditor");
    expect(nameField().value).toBe("Security auditor");
    expect(chosenAccess()).toBe("bots-hire-access-readReport");

    // Words no role is about: the suggestion goes, and what came with it.
    describeIt("Water the plants");
    expect(screen.queryByTestId("new-bot-applied-template")).toBeNull();
    expect(nameField().value).toBe("");
    expect(chosenAccess()).toBe("bots-hire-access-full");
  });

  it("keeps the roles that only look to reading when the runtime does not say what a role usually may do", () => {
    mocks.templates = TEMPLATES.map(({ recommendedAccess: _, ...template }) => template);
    render(<NewBotModal open initialRoleId="security-auditor" onClose={vi.fn()} />);
    expect(chosenAccess()).toBe("bots-hire-access-readReport");
    cleanup();
    render(<NewBotModal open initialRoleId="cto" onClose={vi.fn()} />);
    expect(chosenAccess()).toBe("bots-hire-access-full");
  });

  it("names each access level as the bot's own page does", () => {
    render(<NewBotModal open onClose={vi.fn()} />);
    for (const level of ["full", "askOutward", "readReport"] as const) expect(screen.getByTestId(`bots-hire-access-${level}`).textContent).toContain(accessLabel(level));
    // The runtime asks about an edit too, not only about what leaves the computer (src-tauri/src/bots/access.rs).
    expect(screen.getByTestId("bots-hire-access-askOutward").textContent).toContain("Asks before anything else: an edit, a push, a message or opening a web page.");
  });

  it("a suggestion never changes a name or an access level the person set", () => {
    render(<NewBotModal open onClose={vi.fn()} />);
    fireEvent.change(nameField(), { target: { value: "Argus" } });
    fireEvent.click(screen.getByTestId("bots-hire-access-askOutward"));
    describeIt("Audit every dependency for security vulnerabilities");
    expect(screen.getByTestId("new-bot-applied-template")).toBeTruthy();
    expect(nameField().value).toBe("Argus");
    expect(chosenAccess()).toBe("bots-hire-access-askOutward");
  });

  it("keeps the role's own instructions under the person's words, and sends none when the role is taken as it is", async () => {
    mocks.createBot.mockResolvedValue(makeBot("b1", "Argus"));
    const { rerender } = render(<NewBotModal open initialRoleId="security-auditor" onClose={vi.fn()} onCreated={vi.fn()} />);
    fireEvent.click(screen.getByTestId("bots-hire-submit"));
    await waitFor(() => expect(mocks.createBot).toHaveBeenCalledWith("security-auditor", "Security auditor", { access: "readReport" }));

    rerender(<NewBotModal open={false} initialRoleId="security-auditor" onClose={vi.fn()} onCreated={vi.fn()} />);
    rerender(<NewBotModal open initialRoleId="security-auditor" onClose={vi.fn()} onCreated={vi.fn()} />);
    describeIt("Only look at the login code");
    fireEvent.click(screen.getByTestId("bots-hire-submit"));
    await waitFor(() => expect(mocks.createBot).toHaveBeenCalledTimes(2));
    const text = mocks.createBot.mock.calls[1]?.[2]?.roleText as string;
    expect(text).toMatch(/^# Security auditor\n\n## What you were hired for\n\nOnly look at the login code\n/);
    expect(text).toContain("- Audit PRs for security bugs.");
  });

  it("asks what the bot should do before it hires one with neither words nor a role", () => {
    render(<NewBotModal open onClose={vi.fn()} />);
    fireEvent.change(nameField(), { target: { value: "Argus" } });
    fireEvent.click(screen.getByTestId("bots-hire-submit"));
    expect(screen.getByTestId("new-bot-purpose-error").textContent).toMatch(/Say what it should do/);
    expect(mocks.createBot).not.toHaveBeenCalled();
  });

  it("arrow keys move between what it may do", () => {
    render(<NewBotModal open onClose={vi.fn()} />);
    const first = screen.getByTestId("bots-hire-access-full");
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowDown" });
    expect(chosenAccess()).toBe("bots-hire-access-askOutward");
    expect(document.activeElement).toBe(screen.getByTestId("bots-hire-access-askOutward"));
  });

  it("separates the scrollable form body from the pinned footer with a top hairline", () => {
    render(<NewBotModal open onClose={vi.fn()} />);
    const footer = screen.getByTestId("bots-hire-submit").parentElement;
    expect(footer?.className).toContain("border-t");
    expect(footer?.className).toContain("border-hairline");
  });
});
