import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/menu";
import { setPrefs } from "@/lib/prefs";
import { addFavourite, getFavourites, type ModelSwitchRequest } from "@/lib/favourites";
import type { ModelInfo } from "@/lib/api";
import type { UnifiedModelChoice } from "@/lib/modelLoadouts";
import { AgentModelMenu } from "./AgentModelMenu";

const CLAUDE_MODELS: ModelInfo[] = [
  {
    id: "claude-opus-5-5",
    label: "Opus 5.5",
    harness: "claude",
    efforts: ["low", "medium", "high"],
    defaultEffort: "high",
    acceptsImages: true,
    isDefault: true,
    upgrade: null,
    description: null,
  },
  {
    id: "claude-sonnet-5-5",
    label: "Sonnet 5.5",
    harness: "claude",
    efforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    acceptsImages: true,
    isDefault: false,
    upgrade: null,
    description: null,
  },
];

const ALL_CHOICES: UnifiedModelChoice[] = [
  { provider: "claude", model: "claude-opus-5-5", label: "Opus 5.5", efforts: ["low", "medium", "high"], defaultEffort: "high" },
  { provider: "claude", model: "claude-sonnet-5-5", label: "Sonnet 5.5", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  { provider: "codex", model: "gpt-6.1-sol", label: "GPT-6.1 Sol", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  { provider: "antigravity", model: "gemini-4-neon", label: "Gemini 4 Neon", efforts: [], defaultEffort: null },
];

const AGENTS = [
  { id: "claude", name: "Claude Code", state: "ready" as const },
  { id: "codex", name: "Codex", state: "ready" as const },
  { id: "antigravity", name: "Antigravity", state: "ready" as const },
];

function renderMenu(props: Partial<React.ComponentProps<typeof AgentModelMenu>> = {}) {
  const onPickAgent = vi.fn();
  const onPickModel = vi.fn();
  const onPickEffort = vi.fn();
  const onToggleFast = vi.fn();
  const onSwitch = vi.fn<(req: ModelSwitchRequest) => void>();
  const onEditFavourites = vi.fn();
  const onClose = vi.fn();

  render(
    <DropdownMenu open>
      <DropdownMenuTrigger asChild>
        <button type="button">Open</button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>
        <AgentModelMenu
          context="running"
          current={{ provider: "claude", model: "claude-opus-5-5", effort: "high", fast: false }}
          agents={AGENTS}
          models={CLAUDE_MODELS}
          allChoices={ALL_CHOICES}
          efforts={["low", "medium", "high"]}
          fastSupported
          onPickAgent={onPickAgent}
          onPickModel={onPickModel}
          onPickEffort={onPickEffort}
          onToggleFast={onToggleFast}
          onSwitch={onSwitch}
          onEditFavourites={onEditFavourites}
          onClose={onClose}
          {...props}
        />
      </DropdownMenuContent>
    </DropdownMenu>,
  );

  return { onPickAgent, onPickModel, onPickEffort, onToggleFast, onSwitch, onEditFavourites, onClose };
}

beforeEach(() => {
  localStorage.clear();
  setPrefs({ favourites: [], favouritesMigrated: true });
});

afterEach(cleanup);

describe("AgentModelMenu (P8 + P7 + P6)", () => {
  it("reads downwards from the agent to the effort, and has no Favourites until there is one", () => {
    renderMenu();
    const menu = screen.getByRole("menu");
    const sections = () => [...menu.querySelectorAll("[data-picker-section]")].map((el) => el.getAttribute("data-picker-section"));
    expect(sections()).toEqual(["search", "agent", "model", "effort", "fast"]);
    // The star on a model's row is where a favourite is made.
    fireEvent.click(screen.getByRole("button", { name: "Star Opus 5.5" }));
    expect(sections()).toEqual(["search", "favourites", "agent", "model", "effort", "fast"]);
    expect(screen.getByRole("button", { name: "Add current model to favourites" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Edit favourites" })).toBeTruthy();
  });

  it("folds fixed versions away behind one row, and shows them without closing the menu", () => {
    const alias = { ...CLAUDE_MODELS[0], id: "opus", label: "Opus", alias: true };
    const fixed = ["claude-opus-5-5", "claude-opus-5-0", "claude-opus-4-6"].map((id) => ({ ...CLAUDE_MODELS[0], id, label: id, alias: false }));
    const { onClose, onPickModel } = renderMenu({ models: [alias, ...fixed], current: { provider: "claude", model: "opus", effort: "high", fast: false } });
    const pane = within(screen.getByTestId("model-picker-model"));
    expect(pane.getAllByRole("menuitemradio").map((row) => row.textContent)).toHaveLength(1);
    fireEvent.click(pane.getByRole("menuitem", { name: "Other versions (3)" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(pane.getByRole("menuitemradio", { name: /^claude-opus-4-6/ }));
    expect(onPickModel).toHaveBeenCalledWith("claude-opus-4-6");
  });

  it("pins current model via +, renders brand marks and new-tab indicator for other agents in running context", () => {
    addFavourite({ provider: "claude", model: "claude-opus-5-5", effort: "high", fast: false });
    addFavourite({ provider: "antigravity", model: "gemini-4-neon", effort: null, fast: false, label: "Gemini 4 Neon" });
    const { onSwitch } = renderMenu({ context: "running" });

    const favSection = screen.getByTestId("model-picker-favourites");
    const rows = favSection.querySelectorAll("[data-favourite-row]");
    expect(rows).toHaveLength(2);
    expect(favSection.querySelectorAll('[data-opens-new-tab="true"]')).toHaveLength(1);
    expect(favSection.querySelectorAll('[data-agent-icon="brand"]').length).toBeGreaterThanOrEqual(2);

    fireEvent.click(within(favSection).getByText("Gemini 4 Neon"));
    expect(onSwitch).toHaveBeenCalledWith({
      provider: "antigravity",
      model: "gemini-4-neon",
      effort: null,
      fast: false,
      source: "favourite",
    });
  });

  it("does not show new-tab indicator in new-session context and supports starring via search across all providers", () => {
    addFavourite({ provider: "antigravity", model: "gemini-4-neon", effort: null, fast: false, label: "Gemini 4 Neon" });
    const { onSwitch } = renderMenu({ context: "new", onToggleFast: undefined });

    const favSection = screen.getByTestId("model-picker-favourites");
    expect(favSection.querySelectorAll('[data-opens-new-tab="true"]')).toHaveLength(0);

    const search = screen.getByTestId("model-picker-search");
    fireEvent.change(search, { target: { value: "gpt-6.1" } });

    const starBtn = screen.getByTestId("favorite-toggle-codex-gpt-6.1-sol");
    fireEvent.click(starBtn);
    expect(getFavourites().some((f) => f.provider === "codex" && f.model === "gpt-6.1-sol")).toBe(true);

    fireEvent.click(screen.getByTestId("unified-model-codex-gpt-6.1-sol"));
    expect(onSwitch).toHaveBeenCalledWith({
      provider: "codex",
      model: "gpt-6.1-sol",
      effort: "medium",
      fast: false,
      source: "search",
    });
  });

  it("reorders favourites via drag-and-drop and adds current model via + button", () => {
    addFavourite({ provider: "claude", model: "claude-opus-5-5", effort: "high", fast: true });
    addFavourite({ provider: "codex", model: "gpt-6.1-sol", effort: "medium", fast: false });
    renderMenu({ context: "running", current: { provider: "claude", model: "claude-sonnet-5-5", effort: "medium", fast: false } });

    const dt = {
      effectAllowed: "move",
      data: {} as Record<string, string>,
      setData(k: string, v: string) {
        this.data[k] = v;
      },
      getData(k: string) {
        return this.data[k] ?? "";
      },
    };
    fireEvent.dragStart(screen.getByTestId("favourite-menu-slot-1"), { dataTransfer: dt });
    fireEvent.dragOver(screen.getByTestId("favourite-menu-slot-0"), { dataTransfer: dt });
    fireEvent.drop(screen.getByTestId("favourite-menu-slot-0"), { dataTransfer: dt });
    expect(getFavourites()[0]?.provider).toBe("codex");
    expect(getFavourites()[1]?.provider).toBe("claude");

    fireEvent.click(screen.getByTestId("favourite-menu-add"));
    expect(getFavourites().some((f) => f.provider === "claude" && f.model === "claude-sonnet-5-5")).toBe(true);
  });

  it("stars the focused model row with F, since its star button is off the arrow-key path", () => {
    renderMenu({ context: "new" });
    fireEvent.change(screen.getByTestId("model-picker-search"), { target: { value: "sonnet" } });
    const sonnet = screen.getByTestId("unified-model-claude-claude-sonnet-5-5");
    expect(sonnet.getAttribute("aria-keyshortcuts")).toBe("F");
    expect(sonnet.getAttribute("title")).toMatch(/F to star/);
    fireEvent.keyDown(sonnet, { key: "f" });
    expect(getFavourites().map((f) => `${f.provider}/${f.model}`)).toEqual(["claude/claude-sonnet-5-5"]);
    expect(sonnet.getAttribute("title")).toMatch(/F to unstar/);
    // A modifier leaves F to the app's own shortcuts.
    fireEvent.keyDown(sonnet, { key: "f", ctrlKey: true });
    expect(getFavourites()).toHaveLength(1);
    fireEvent.keyDown(sonnet, { key: "F" });
    expect(getFavourites()).toEqual([]);
  });

  it("offers a form's own default model and effort, and keeps other agents' favourites out of a fixed-agent form", () => {
    addFavourite({ provider: "codex", model: "gpt-6.1-sol", effort: "medium", fast: false });
    const { onSwitch } = renderMenu({
      context: "new",
      testIdPrefix: "reviewer-model",
      current: { provider: "claude", model: null, effort: null, fast: false },
      defaultModelLabel: "The author's model",
      allowDefaultEffort: true,
      defaultEffortLabel: "The author's effort",
      pickableProviders: ["claude"],
      onToggleFast: undefined,
    });
    expect(screen.getByTestId("reviewer-model-model")).toBeTruthy();
    expect(screen.getByTestId("reviewer-model-effort").textContent).toContain("The author's effort");
    expect(screen.queryByText("Fast")).toBeNull();
    const codex = screen.getByTestId("model-picker-favorite-codex-gpt-6.1-sol") as HTMLButtonElement;
    expect(codex.disabled).toBe(true);
    expect(codex.getAttribute("title")).toMatch(/cannot be chosen here/);
    fireEvent.click(codex);
    expect(onSwitch).not.toHaveBeenCalled();
  });

  it("shows the agents, their models and the effort at once, where clicking another agent previews its models and opens in a new tab in running context", () => {
    const { onPickAgent, onSwitch, onClose, onPickEffort, onToggleFast } = renderMenu({ context: "running" });

    // Everything is there at once, without nested submenus.
    expect(screen.getByTestId("model-picker-panes")).toBeTruthy();
    const modelPane = screen.getByTestId("model-picker-model");
    expect(within(modelPane).getByRole("menuitemradio", { name: "Opus 5.5" })).toBeTruthy();
    expect(within(modelPane).getByRole("menuitemradio", { name: "Sonnet 5.5" })).toBeTruthy();

    // Effort and Fast are under the models and can be clicked directly.
    const effortPane = screen.getByTestId("model-picker-effort");
    fireEvent.click(within(effortPane).getByRole("menuitemradio", { name: "Medium" }));
    expect(onPickEffort).toHaveBeenCalledWith("medium");

    fireEvent.click(screen.getByTestId("model-picker-fast-mode"));
    expect(onToggleFast).toHaveBeenCalledWith(true);

    // Clicking Codex in the row of agents previews Codex models without calling onPickAgent or closing.
    fireEvent.click(screen.getByTestId("model-picker-agent-codex"));
    expect(onPickAgent).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(within(modelPane).getByText("Codex")).toBeTruthy();
    expect(within(modelPane).getByText("GPT-6.1 Sol")).toBeTruthy();
    expect(modelPane.querySelector('[data-opens-new-tab="true"]')).toBeTruthy();

    // Picking a previewed model triggers onSwitch with source "agent".
    fireEvent.click(screen.getByTestId("unified-model-codex-gpt-6.1-sol"));
    expect(onSwitch).toHaveBeenCalledWith({
      provider: "codex",
      model: "gpt-6.1-sol",
      effort: "medium",
      fast: false,
      source: "agent",
    });
    expect(onClose).toHaveBeenCalled();
  });

  it("switches agent directly from the row of agents in new-session context without closing the menu", () => {
    const { onPickAgent, onClose } = renderMenu({ context: "new", onToggleFast: undefined });
    fireEvent.click(screen.getByTestId("model-picker-agent-antigravity"));
    expect(onPickAgent).toHaveBeenCalledWith("antigravity");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("only lists Claude, Codex, ChatGPT, and Antigravity in the row of agents and search results", () => {
    renderMenu({
      context: "new",
      agents: [
        ...AGENTS,
        { id: "chatgpt", name: "ChatGPT", state: "ready" as const },
        { id: "opencode", name: "OpenCode", state: "missing" as const, available: false },
        { id: "cursor", name: "Cursor", state: "missing" as const, available: false },
        { id: "gemini", name: "Gemini CLI", state: "missing" as const, available: false },
      ],
      allChoices: [
        ...ALL_CHOICES,
        { provider: "opencode", model: "local/custom", label: "Custom model", efforts: [], defaultEffort: null },
        { provider: "cursor", model: "cursor-fast", label: "Cursor Fast", efforts: [], defaultEffort: null },
      ],
    });

    const rail = screen.getByTestId("model-picker-agent");
    expect(within(rail).getByTestId("model-picker-agent-claude")).toBeTruthy();
    expect(within(rail).getByTestId("model-picker-agent-codex")).toBeTruthy();
    expect(within(rail).getByTestId("model-picker-agent-antigravity")).toBeTruthy();
    expect(within(rail).getByTestId("model-picker-agent-chatgpt")).toBeTruthy();
    expect(within(rail).queryByTestId("model-picker-agent-opencode")).toBeNull();
    expect(within(rail).queryByTestId("model-picker-agent-cursor")).toBeNull();
    expect(within(rail).queryByTestId("model-picker-agent-gemini")).toBeNull();

    fireEvent.change(screen.getByTestId("model-picker-search"), { target: { value: "Custom" } });
    expect(screen.getByTestId("model-picker-no-match")).toBeTruthy();
  });

  it("keeps rail filtering intact when running-context agents are all unavailable and omits Fast divider when no efforts exist", () => {
    renderMenu({
      context: "running",
      efforts: [],
      fastSupported: true,
      agents: [
        { id: "claude", name: "Claude Code", state: "missing" as const, available: false },
        { id: "codex", name: "Codex", state: "missing" as const, available: false },
        { id: "opencode", name: "OpenCode", state: "missing" as const, available: false },
      ],
    });

    const rail = screen.getByTestId("model-picker-agent");
    expect(within(rail).getByTestId("model-picker-agent-claude")).toBeTruthy();
    expect(within(rail).getByTestId("model-picker-agent-codex")).toBeTruthy();
    expect(within(rail).queryByTestId("model-picker-agent-opencode")).toBeNull();

    expect(screen.queryByTestId("model-picker-effort")).toBeNull();
    expect(screen.getByTestId("model-picker-fast-mode")).toBeTruthy();
    expect(screen.queryByTestId("fast-mode-divider")).toBeNull();
  });

  it("shows Sign in required with a sign-in link when browsing a signed-out cloud agent (A4)", () => {
    const onSignIn = vi.fn();
    const onClose = vi.fn();
    renderMenu({
      context: "running",
      onClose,
      agents: [
        { id: "claude", name: "Claude Code", state: "ready" as const },
        { id: "antigravity", name: "Antigravity", state: "ready" as const, signInRequired: true, onSignIn },
      ],
    });

    fireEvent.click(screen.getByTestId("model-picker-agent-antigravity"));
    const banner = screen.getByTestId("model-picker-signin-required");
    expect(banner.textContent).toContain("Sign in required");
    fireEvent.click(within(banner).getByRole("button", { name: /sign in/i }));
    expect(onSignIn).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("shows Connecting to the workspace with Retry when remote agent discovery is pending or failed (A9)", () => {
    const onRetryWorkspace = vi.fn();
    renderMenu({
      context: "running",
      workspaceConnecting: true,
      workspaceError: "temporarily unavailable",
      onRetryWorkspace,
    });

    const notice = screen.getByTestId("model-picker-workspace-status");
    expect(notice.textContent).toContain("Connecting to the workspace…");
    fireEvent.click(within(notice).getByRole("button", { name: /retry/i }));
    expect(onRetryWorkspace).toHaveBeenCalledOnce();
  });
});
