import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, BotRoleTemplate } from "@/types/bots";
import { readBotPrefs } from "@/lib/botPrefs";

const mocks = vi.hoisted(() => ({
  createBot: vi.fn(),
  loadBotTemplates: vi.fn(),
  moveBot: vi.fn(),
  reconnectMachine: vi.fn(),
  openBot: vi.fn(),
  openFolderDialog: vi.fn(),
  attachProject: vi.fn(),
  bots: [] as Bot[],
  templates: null as BotRoleTemplate[] | null,
  projects: [] as { path: string; name: string; archived?: boolean }[],
  harnesses: [
    { id: "claude", name: "Claude Code" },
    { id: "codex", name: "Codex" },
    { id: "antigravity", name: "Antigravity" },
  ],
  models: [
    { harness: "claude", id: "claude-opus-4-6", label: "Claude Opus 4.6" },
    { harness: "claude", id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
    { harness: "codex", id: "gpt-5.4", label: "GPT-5.4" },
    { harness: "antigravity", id: "gemini-4-neon", label: "Gemini 4 Neon" },
    { harness: "antigravity", id: "gemini-4-carbon", label: "Gemini 4 Carbon" },
  ],
  machines: {
    ready: true,
    machines: [] as { machineId: string; name: string }[],
    states: {} as Record<string, { state: string }>,
    connections: {} as Record<string, unknown>,
    attachErrors: {},
    error: null,
  },
  cloudOrgs: {} as Record<
    string,
    {
      orgId: string;
      workspaces: {
        workspace: { id: string; name: string; state: string; deletedAt?: string | null };
      }[];
    }
  >,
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

vi.mock("@/lib/machineConnections", () => ({
  useMachineConnections: () => mocks.machines,
  reconnectMachine: (...args: unknown[]) => mocks.reconnectMachine(...args),
}));

vi.mock("@/lib/cloudCatalog", () => ({
  useCloudCatalog: () => ({ orgs: mocks.cloudOrgs }),
}));

vi.mock("@/lib/models", () => ({
  useModels: () => mocks.models,
  prettyModelId: (id: string) => id,
}));

vi.mock("@/lib/sessions", () => ({
  openBot: (...args: unknown[]) => mocks.openBot(...args),
  useSessionStore: () => ({
    harnesses: mocks.harnesses,
    projects: mocks.projects,
  }),
}));

vi.mock("@/lib/projectStart", () => ({
  attachProject: (...args: unknown[]) => mocks.attachProject(...args),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (...args: unknown[]) => mocks.openFolderDialog(...args),
}));

import { NewBotModal } from "./NewBotModal";

const SAMPLE_TEMPLATES: BotRoleTemplate[] = [
  {
    id: "cto",
    title: "CTO",
    description: "Owns architecture, reviews PRs, and keeps engineering moving.",
    role: "# CTO\n",
    skills: ["code-review", "architecture"],
    duties: [
      {
        id: "d1",
        title: "Daily PR triage",
        description: "Review open pull requests each morning.",
        wake: { kind: "schedule", cron: "0 9 * * 1-5" },
        enabled: false,
      },
    ],
    recommendedAccess: "full",
  },
  {
    id: "security-auditor",
    title: "Security auditor",
    description: "Audits changes for security issues and writes reports.",
    role: "# Security auditor\n",
    skills: ["security"],
    duties: [],
    recommendedAccess: "readReport",
  },
];

function makeBot(id: string, name: string): Bot {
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
    created: "2026-01-01T00:00:00Z",
    modified: "2026-01-01T00:00:00Z",
  };
}

describe("NewBotModal", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mocks.bots = [];
    mocks.templates = SAMPLE_TEMPLATES;
    mocks.projects = [
      { path: "D:/code/alpha", name: "Alpha" },
      { path: "D:/code/beta", name: "Beta" },
    ];
    mocks.machines = {
      ready: true,
      machines: [
        { machineId: "m-online", name: "Build Server" },
        { machineId: "m-offline", name: "Studio Mac" },
      ],
      states: {
        "m-online": { state: "direct" },
        "m-offline": { state: "idle" },
      },
      connections: {
        "m-online": { client: {} },
      },
      attachErrors: {},
      error: null,
    };
    mocks.cloudOrgs = {
      org1: {
        orgId: "org1",
        workspaces: [
          { workspace: { id: "ws1", name: "dev-backend-vm", state: "suspended" } },
          { workspace: { id: "ws2", name: "vm-staging-eu", state: "running" } },
        ],
      },
    };
    mocks.createBot.mockReset();
    mocks.loadBotTemplates.mockReset().mockResolvedValue(SAMPLE_TEMPLATES);
    mocks.moveBot.mockReset();
    mocks.reconnectMachine.mockReset().mockResolvedValue(undefined);
    mocks.openBot.mockReset();
    mocks.openFolderDialog.mockReset();
    mocks.attachProject.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders readable host options below trigger, groups unavailable hosts with Reconnect, and shows only Manage hosts", async () => {
    const onManageHosts = vi.fn();
    render(<NewBotModal open onClose={vi.fn()} onManageHosts={onManageHosts} />);

    fireEvent.click(screen.getByTestId("new-bot-host-trigger"));
    const menu = screen.getByTestId("new-bot-host-menu");

    // Opens below the trigger (never flipped above)
    expect(menu.className).toContain("top-[calc(100%+6px)]");
    expect(menu.className).not.toContain("bottom-[calc(100%+6px)]");

    // Full host names and calm sleeping copy (never move-specific wording)
    expect(menu.textContent).toContain("dev-backend-vm");
    expect(menu.textContent).toContain("Sleeping · wakes on create");
    expect(menu.textContent).not.toContain("wakes for the move");

    // Offline machine is in Unavailable group with inline Reconnect action
    const unavailable = screen.getByTestId("new-bot-host-unavailable");
    expect(unavailable.textContent).toContain("Studio Mac");
    fireEvent.click(screen.getByTestId("new-bot-host-reconnect"));
    expect(mocks.reconnectMachine).toHaveBeenCalledWith("m-offline");
    // Reconnecting keeps host menu open
    expect(screen.getByTestId("new-bot-host-menu")).toBeTruthy();

    // Footer shows only Manage hosts (no Add host entry)
    expect(screen.queryByTestId("new-bot-add-host-trigger")).toBeNull();
    expect(screen.getByTestId("new-bot-manage-hosts")).toBeTruthy();
    fireEvent.click(screen.getByTestId("new-bot-manage-hosts"));
    expect(onManageHosts).toHaveBeenCalledTimes(1);
  });

  it("moves newly created bot to selected remote host and persists bound project and fast mode", async () => {
    const created = makeBot("b-remote", "Nova");
    mocks.createBot.mockResolvedValue(created);
    mocks.moveBot.mockResolvedValue({
      bot: { ...created, runsOn: "cloud:org1:ws1" },
      notes: [],
    });

    const onCreated = vi.fn();
    render(<NewBotModal open onClose={vi.fn()} onCreated={onCreated} />);

    fireEvent.change(screen.getByTestId("bots-hire-name"), { target: { value: "Nova" } });
    fireEvent.change(screen.getByTestId("new-bot-description"), {
      target: { value: "Handles deploys and triage." },
    });

    // Pick sleeping cloud host
    fireEvent.click(screen.getByTestId("new-bot-host-trigger"));
    fireEvent.click(
      screen.getAllByTestId("new-bot-host-option").find((el) => el.dataset.hostKey === "cloud:org1:ws1")!,
    );
    expect(screen.getByTestId("new-bot-host-hint").textContent).toMatch(/wakes automatically/i);

    // Pick Claude Opus + High effort + Fast + Ask outward permission via dropdown menu
    fireEvent.click(screen.getByTestId("new-bot-agent-trigger"));
    fireEvent.click(screen.getByTestId("new-bot-model-claude-opus-4-6"));
    fireEvent.click(screen.getByTestId("new-bot-effort-high"));
    fireEvent.click(screen.getByTestId("new-bot-fast-switch"));
    fireEvent.click(screen.getByTestId("new-bot-permissions-trigger"));
    expect(screen.getByTestId("new-bot-permissions-menu")).toBeTruthy();
    fireEvent.click(screen.getByTestId("new-bot-permission-askOutward"));

    // Link project
    fireEvent.click(screen.getByTestId("new-bot-link-project"));
    fireEvent.click(screen.getAllByTestId("new-bot-project-option")[0]!);
    expect(screen.getByTestId("new-bot-linked-project").textContent).toContain("Alpha");

    // Submit
    fireEvent.click(screen.getByTestId("bots-hire-submit"));

    await waitFor(() => expect(mocks.createBot).toHaveBeenCalledTimes(1));
    expect(mocks.createBot).toHaveBeenCalledWith(
      "cto",
      "Nova",
      expect.objectContaining({
        access: "askOutward",
        harness: "claude",
        model: "claude-opus-4-6",
        effort: "high",
      }),
    );

    await waitFor(() =>
      expect(mocks.moveBot).toHaveBeenCalledWith(
        created,
        { kind: "cloud", key: "cloud:org1:ws1", orgId: "org1", workspaceId: "ws1" },
        expect.any(Function),
      ),
    );

    const savedPrefs = readBotPrefs("b-remote");
    expect(savedPrefs.boundProject).toBe("D:/code/alpha");
    expect(savedPrefs.fastMode).toBe(true);
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "b-remote", runsOn: "cloud:org1:ws1" }));
  });

  it("validates empty and duplicate bot names with a one-click suggestion", () => {
    mocks.bots = [makeBot("b1", "Atlas")];
    render(<NewBotModal open onClose={vi.fn()} />);

    // Empty name validation
    fireEvent.click(screen.getByTestId("bots-hire-submit"));
    expect(screen.getByTestId("new-bot-name-error").textContent).toContain("Add a name");

    // Duplicate name shows suggestion pill
    fireEvent.change(screen.getByTestId("bots-hire-name"), { target: { value: "Atlas" } });
    expect(screen.getByTestId("new-bot-name-error").textContent).toMatch(/already exists/i);
    fireEvent.click(screen.getByTestId("new-bot-name-suggestion"));
    expect((screen.getByTestId("bots-hire-name") as HTMLInputElement).value).toBe("Atlas 2");
    expect(screen.queryByTestId("new-bot-name-error")).toBeNull();
  });

  it("opens full BotTemplatesModal, filters templates, and applies selection without losing edits", () => {
    render(<NewBotModal open onClose={vi.fn()} />);

    fireEvent.click(screen.getByTestId("new-bot-template-trigger"));
    expect(screen.getByTestId("bot-templates-modal")).toBeTruthy();

    fireEvent.change(screen.getByTestId("bot-templates-search"), { target: { value: "security" } });
    fireEvent.click(screen.getByTestId("bot-template-row-security-auditor"));
    fireEvent.click(screen.getByTestId("bot-template-use"));

    expect(screen.queryByTestId("bot-templates-modal")).toBeNull();
    expect((screen.getByTestId("bots-hire-name") as HTMLInputElement).value).toBe("Security auditor");
    expect(screen.getByTestId("new-bot-template-summary").textContent).toContain("Security auditor");
  });

  it("does not wipe typed name when templates resolve asynchronously", async () => {
    let resolveTemplates!: (list: BotRoleTemplate[]) => void;
    mocks.templates = null;
    mocks.loadBotTemplates.mockReturnValue(
      new Promise<BotRoleTemplate[]>((resolve) => {
        resolveTemplates = resolve;
      }),
    );

    render(<NewBotModal open onClose={vi.fn()} />);
    fireEvent.change(screen.getByTestId("bots-hire-name"), { target: { value: "Custom Bot" } });

    await act(async () => {
      resolveTemplates(SAMPLE_TEMPLATES);
    });

    expect((screen.getByTestId("bots-hire-name") as HTMLInputElement).value).toBe("Custom Bot");
  });

  it("prompts before discarding unsaved draft when clicking Manage hosts", () => {
    const onManageHosts = vi.fn();
    const onClose = vi.fn();
    render(<NewBotModal open onClose={onClose} onManageHosts={onManageHosts} />);

    fireEvent.change(screen.getByTestId("bots-hire-name"), { target: { value: "Draft Bot" } });
    fireEvent.click(screen.getByTestId("new-bot-host-trigger"));
    fireEvent.click(screen.getByTestId("new-bot-manage-hosts"));

    expect(screen.getByTestId("new-bot-leave-confirm")).toBeTruthy();
    expect(onManageHosts).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("new-bot-leave-discard"));
    expect(onClose).toHaveBeenCalled();
    expect(onManageHosts).toHaveBeenCalled();
  });

  it("shows Antigravity alongside Claude Code and Codex below trigger and creates Antigravity bots", async () => {
    const created = makeBot("b-agy", "Orion");
    mocks.createBot.mockResolvedValue({ ...created, harness: "antigravity", model: "gemini-4-neon" });
    render(<NewBotModal open onClose={vi.fn()} />);

    fireEvent.change(screen.getByTestId("bots-hire-name"), { target: { value: "Orion" } });
    fireEvent.click(screen.getByTestId("new-bot-agent-trigger"));

    const menu = screen.getByTestId("new-bot-agent-menu");
    expect(menu.className).toContain("top-[calc(100%+6px)]");
    expect(menu.className).not.toContain("bottom-[calc(100%+6px)]");

    // All three agents present on the rail
    expect(screen.getByTestId("new-bot-agent-rail-claude")).toBeTruthy();
    expect(screen.getByTestId("new-bot-agent-rail-codex")).toBeTruthy();
    expect(screen.getByTestId("new-bot-agent-rail-antigravity")).toBeTruthy();

    // Select Antigravity and pick Gemini 4 Neon
    fireEvent.click(screen.getByTestId("new-bot-agent-rail-antigravity"));
    expect(screen.getByTestId("new-bot-model-default-antigravity").textContent).toContain(
      "Antigravity default",
    );
    fireEvent.click(screen.getByTestId("new-bot-model-gemini-4-neon"));
    expect(screen.getByTestId("new-bot-agent-trigger").textContent).toContain("Gemini 4 Neon");

    fireEvent.click(screen.getByTestId("bots-hire-submit"));
    await waitFor(() =>
      expect(mocks.createBot).toHaveBeenCalledWith(
        "cto",
        "Orion",
        expect.objectContaining({
          harness: "antigravity",
          model: "gemini-4-neon",
        }),
      ),
    );
  });

  it("supports avatar carousel, grid toggle, color swatches, and custom upload reset", async () => {
    render(<NewBotModal open onClose={vi.fn()} />);

    fireEvent.click(screen.getByTestId("new-bot-avatar-trigger"));
    expect(screen.getByTestId("new-bot-avatar-picker")).toBeTruthy();

    fireEvent.click(screen.getByTestId("new-bot-avatar-next"));
    fireEvent.click(screen.getByTestId("new-bot-avatar-color-lavender"));
    fireEvent.click(screen.getByTestId("new-bot-avatar-grid-toggle"));
    expect(screen.getByTestId("new-bot-avatar-grid")).toBeTruthy();
    fireEvent.click(screen.getByTestId("new-bot-avatar-fox"));

    const file = new File([new Uint8Array([137, 80, 78, 71])], "pic.png", { type: "image/png" });
    fireEvent.change(screen.getByTestId("new-bot-avatar-file-input"), { target: { files: [file] } });
    await waitFor(() => expect(screen.getByTestId("new-bot-avatar-use-mascot")).toBeTruthy());

    fireEvent.click(screen.getByTestId("new-bot-avatar-use-mascot"));
    expect(screen.queryByTestId("new-bot-avatar-use-mascot")).toBeNull();
  });

  it("supports cross-agent search, agent default model, all permission tiers, and Ctrl+Enter submit", async () => {
    const created = makeBot("b-codex", "Codex Helper");
    mocks.createBot.mockResolvedValue(created);
    render(<NewBotModal open onClose={vi.fn()} />);

    fireEvent.change(screen.getByTestId("bots-hire-name"), { target: { value: "Codex Helper" } });
    fireEvent.click(screen.getByTestId("new-bot-agent-trigger"));

    // Cross-agent search finds Codex model
    fireEvent.change(screen.getByTestId("new-bot-agent-search"), { target: { value: "gpt" } });
    expect(screen.getByTestId("new-bot-model-gpt-5.4")).toBeTruthy();

    // Switch rail to Codex and choose Codex default
    fireEvent.click(screen.getByTestId("new-bot-agent-rail-codex"));
    fireEvent.click(screen.getByTestId("new-bot-model-default-codex"));

    // Select Read & report permission
    fireEvent.click(screen.getByTestId("new-bot-permissions-trigger"));
    fireEvent.click(screen.getByTestId("new-bot-permission-readReport"));

    // Submit via Ctrl+Enter
    fireEvent.keyDown(screen.getByTestId("new-bot-modal"), { key: "Enter", ctrlKey: true });

    await waitFor(() =>
      expect(mocks.createBot).toHaveBeenCalledWith(
        "cto",
        "Codex Helper",
        expect.objectContaining({
          access: "readReport",
          harness: "codex",
        }),
      ),
    );
  });

  it("supports project search, re-opening linked project, unlink, Add project, and Manage projects", async () => {
    mocks.openFolderDialog.mockResolvedValue("D:/code/gamma");
    mocks.attachProject.mockImplementation(async (dir: string) => {
      const added = { path: dir, name: "Gamma" };
      mocks.projects = [...mocks.projects, added];
      return added;
    });
    const onManageProjects = vi.fn();

    render(<NewBotModal open onClose={vi.fn()} onManageProjects={onManageProjects} />);

    fireEvent.click(screen.getByTestId("new-bot-link-project"));
    const projectMenu = screen.getByTestId("new-bot-project-menu");
    expect(projectMenu.className).toContain("top-[calc(100%+6px)]");
    expect(projectMenu.className).not.toContain("bottom-[calc(100%+6px)]");
    fireEvent.change(screen.getByTestId("new-bot-project-search"), { target: { value: "beta" } });
    expect(screen.getAllByTestId("new-bot-project-option")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("new-bot-project-option"));
    expect(screen.getByTestId("new-bot-linked-project").textContent).toContain("Beta");

    // Re-open via pill and add a new project
    fireEvent.click(screen.getByTestId("new-bot-change-project"));
    fireEvent.click(screen.getByTestId("new-bot-add-project"));
    await waitFor(() => expect(mocks.attachProject).toHaveBeenCalledWith("D:/code/gamma", { openSession: false }));
    await waitFor(() => expect(screen.getByTestId("new-bot-linked-project").textContent).toContain("Gamma"));

    // Unlink and click Manage projects
    fireEvent.click(screen.getByTestId("new-bot-unlink-project"));
    fireEvent.click(screen.getByTestId("new-bot-link-project"));
    fireEvent.click(screen.getByTestId("new-bot-manage-projects"));
    expect(onManageProjects).toHaveBeenCalled();
  });

  it("does not close NewBotModal on a defaultPrevented Escape event from a nested dialog", () => {
    const onClose = vi.fn();
    render(<NewBotModal open onClose={onClose} />);

    const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    event.preventDefault();
    window.dispatchEvent(event);
    expect(onClose).not.toHaveBeenCalled();
  });
});
