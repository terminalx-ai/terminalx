import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@/icons", () => new Proxy({}, { has: () => true, get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg data-icon={String(prop)} {...props} />) }));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Tooltip: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipTrigger: ({ children }: { children: import("react").ReactNode }) => children,
  TooltipContent: () => null,
  Kbd: ({ children }: { children: import("react").ReactNode }) => <kbd data-slot="kbd">{children}</kbd>,
  KbdGroup: ({ keys }: { keys: string[] }) => <span data-slot="kbd">{keys.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>,
}));
import type { ModelInfo } from "@/lib/api";
import type { HarnessInfo } from "@/types/session";

// The agents' own model lists are read from the machine; everything else (modes, labels, preferences) is real.
const catalog = vi.hoisted(() => ({ models: [] as ModelInfo[] }));
vi.mock("@/lib/models", async (original) => ({
  ...(await original<typeof import("@/lib/models")>()),
  useModels: (harness?: string) => catalog.models.filter((m) => !harness || m.harness === harness),
}));

const HARNESSES = [{ id: "claude", name: "Claude Code", available: true }] as HarnessInfo[];

/** New Session's chip as it draws from the saved preferences, with the modules as a fresh start loads them. */
async function renderChip(split = false) {
  const { AgentMenu } = await import("./AgentMenu");
  const { useSessionAgent } = await import("@/lib/useSessionAgent");
  function Chip() {
    return <AgentMenu split={split} selection={useSessionAgent(HARNESSES)} />;
  }
  render(<Chip />);
  return screen.getByTestId("agent-menu");
}

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
  catalog.models = [{ id: "opus", label: "Opus", harness: "claude", efforts: ["low", "high"], defaultEffort: "high", acceptsImages: true, isDefault: true, upgrade: null, description: null }];
});
afterEach(cleanup);

describe("the new-session chip shows the permission mode (PRO-162)", () => {
  it("reads Ask every time on a fresh profile, in the screen reader's name too", async () => {
    const chip = await renderChip();
    expect(screen.getByTestId("agent-mode").textContent).toBe("·Ask every time");
    expect(chip.getAttribute("aria-label")).toBe("Opus High, Ask every time");
    expect(chip.getAttribute("title")).toBe("Claude Code · Ask every time");
  });

  it.each([
    ["plan", "Plan", "text-info"],
    ["auto", "Auto", "text-muted-foreground"],
    ["acceptEdits", "Accept edits", "text-muted-foreground"],
    ["manual", "Ask every time", "text-muted-foreground"],
  ])("shows the remembered %s mode as %s", async (mode, label, tone) => {
    localStorage.setItem("raccoon.prefs", JSON.stringify({ lastMode: mode }));
    const chip = await renderChip();
    const shown = screen.getByTestId("agent-mode");
    expect(shown.textContent).toBe(`·${label}`);
    expect(shown.className).toContain(tone);
    expect(shown.querySelector("[data-icon]")).toBeNull();
    expect(chip.getAttribute("aria-label")).toBe(`Opus High, ${label}`);
  });

  it("marks Bypass as a warning, with its icon and what it means", async () => {
    localStorage.setItem("raccoon.prefs", JSON.stringify({ lastMode: "bypassPermissions" }));
    const chip = await renderChip();
    const shown = screen.getByTestId("agent-mode");
    expect(shown.textContent).toBe("·Full access");
    expect(shown.className).toContain("text-warning");
    expect(shown.querySelector("[data-icon]")).not.toBeNull();
    expect(shown.getAttribute("title")).toBe("The agent runs commands and edits files without asking");
    expect(chip.getAttribute("aria-label")).toBe("Opus High, Full access");
  });
});

describe("split in two chips, as the new-session box shows them (PRO-396)", () => {
  it("puts the model and effort on one chip and the permission mode on its own, each with its own menu", async () => {
    const chip = await renderChip(true);
    expect(chip.textContent).toBe("OpusHigh");
    expect(chip.getAttribute("aria-label")).toBe("Opus High");
    const mode = screen.getByTestId("agent-mode");
    expect(mode.tagName).toBe("BUTTON");
    expect(mode.textContent).toBe("Ask every time");
    expect(mode.getAttribute("aria-label")).toBe("Permissions: Ask every time");

    fireEvent.click(chip);
    expect(within(await screen.findByRole("menu")).queryByText("Permissions")).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    fireEvent.click(mode);
    fireEvent.click(within(await screen.findByRole("menu")).getByRole("menuitemradio", { name: /^Plan/ }));
    expect(screen.getByTestId("agent-mode").textContent).toBe("Plan");
    expect(screen.getByTestId("agent-mode").className).toContain("text-info");
  });

  it("still marks Bypass as a warning on its chip", async () => {
    localStorage.setItem("raccoon.prefs", JSON.stringify({ lastMode: "bypassPermissions" }));
    await renderChip(true);
    const mode = screen.getByTestId("agent-mode");
    expect(mode.textContent).toBe("Full access");
    expect(mode.className).toContain("text-warning");
    expect(mode.getAttribute("title")).toBe("The agent runs commands and edits files without asking");
  });
});

describe("the picker's layout", () => {
  it("shows the agents, the models and the effort inline alongside the Permissions submenu", async () => {
    fireEvent.click(await renderChip());
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByTestId("model-picker-agent-claude")).toBeTruthy();
    expect(within(within(menu).getByTestId("model-picker-model")).getByRole("menuitemradio", { name: "Opus" })).toBeTruthy();
    const efforts = within(menu).getByTestId("model-picker-effort");
    expect(within(efforts).getAllByRole("menuitemradio").map((item) => item.textContent)).toEqual(["Low", "High"]);
    expect(within(menu).getByRole("menuitem", { name: /^Permissions/ })).toBeTruthy();

    fireEvent.click(within(efforts).getByRole("menuitemradio", { name: "Low" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(screen.getByTestId("agent-effort").textContent).toBe("Low");
  });

  it("keeps a long list of models to a bounded height, folded to the first few", async () => {
    const manyHarnesses = Array.from({ length: 22 }, (_, i) => ({
      id: i === 0 ? "claude" : `agent-${i}`,
      name: i === 0 ? "Claude Code" : `Agent ${i}`,
      available: true,
    })) as HarnessInfo[];
    catalog.models = Array.from({ length: 24 }, (_, i) => ({
      id: `model-${i}`,
      label: `Model ${i + 1}`,
      harness: "claude",
      efforts: ["low", "high"],
      defaultEffort: "high",
      acceptsImages: true,
      isDefault: i === 0,
      upgrade: null,
      description: null,
    }));

    const { AgentMenu } = await import("./AgentMenu");
    const { useSessionAgent } = await import("@/lib/useSessionAgent");
    function ManyChip() {
      return <AgentMenu selection={useSessionAgent(manyHarnesses)} />;
    }
    render(<ManyChip />);

    fireEvent.click(screen.getByTestId("agent-menu"));
    const menu = await screen.findByRole("menu");

    const agentRail = within(menu).getByTestId("model-picker-agent");
    expect(within(agentRail).getAllByRole("menuitem").length).toBe(1);

    const modelPane = within(menu).getByTestId("model-picker-model");
    const modelScroll = modelPane.querySelector(".overflow-y-auto");
    expect(modelScroll).toBeTruthy();
    expect(modelScroll?.className).toContain("overscroll-contain");
    expect(modelScroll?.className).toContain("scrollbar-thin");
    // The first few, and the rest behind one row.
    expect(within(modelPane).getAllByRole("menuitemradio").length).toBe(5);
    fireEvent.click(within(modelPane).getByRole("menuitem", { name: "Other versions (19)" }));
    expect(within(modelPane).getAllByRole("menuitemradio").length).toBe(24);
  });
});

describe("the issue start's chip opens the one picker (P8)", () => {
  it("shows Search, Favourites with logos, and Permissions in the same menu", async () => {
    localStorage.setItem("raccoon.prefs", JSON.stringify({ favourites: [{ provider: "claude", model: "opus", effort: "high", fast: false }], favouritesMigrated: true }));
    const chip = await renderChip();
    fireEvent.click(chip);
    expect(await screen.findByTestId("model-picker-search")).toBeTruthy();
    const row = screen.getByTestId("favourite-menu-slot-0");
    expect(row.querySelector('[data-agent-id="claude"]')).toBeTruthy();
    expect(row.textContent).toContain("Opus");
    expect(screen.getByText("Permissions")).toBeTruthy();
  });
});
