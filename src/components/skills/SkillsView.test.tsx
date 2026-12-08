import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SkillsView } from "./SkillsView";
import type { DiscoveredSkill } from "@/types/skills";

const list = vi.hoisted(() => vi.fn(async (): Promise<DiscoveredSkill[]> => []));
const detail = vi.hoisted(() => vi.fn(async () => ({
  markdown: "# Sample Skill\n\nDetailed guidance.",
  files: [{ name: "SKILL.md", path: "SKILL.md", isDir: false, executable: false }],
  executableFiles: [],
})));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  skills: { list, detail },
}));

beforeEach(() => {
  list.mockReset().mockResolvedValue([]);
  detail.mockClear();
});
afterEach(cleanup);

it("offers a refresh in the empty centered state using the existing discovery flow", async () => {
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  const heading = await screen.findByRole("heading", { name: "Skills", level: 2 });
  expect(heading).toBeTruthy();
  await waitFor(() => expect(list).toHaveBeenCalledWith("/repo", false));
  fireEvent.click(within(heading.parentElement!).getByRole("button", { name: "Refresh skills" }));
  await waitFor(() => expect(list).toHaveBeenCalledWith("/repo", true));
});

it("renders centered Customizations with Marketplace | Installed toggle, compact categories, and hidden filter popover", async () => {
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  expect(screen.getByRole("heading", { name: "Customizations", level: 1 })).toBeTruthy();
  const installedTab = screen.getByRole("tab", { name: "Installed" });
  const marketplaceTab = screen.getByRole("tab", { name: "Marketplace" });
  expect(installedTab.getAttribute("aria-selected")).toBe("true");
  expect(marketplaceTab.getAttribute("aria-selected")).toBe("false");
  expect(screen.getByRole("button", { name: /^All/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Skills/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Plugins/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^MCP/ })).toBeTruthy();
  // Secondary agent/source chips are tucked inside the Filter popover by default.
  expect(screen.queryByTestId("customizations-filter-popover")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Filter by agent or source" }));
  expect(screen.getByTestId("customizations-filter-popover")).toBeTruthy();

  fireEvent.click(marketplaceTab);
  expect(marketplaceTab.getAttribute("aria-selected")).toBe("true");
  expect(screen.getByTestId("customizations-marketplace")).toBeTruthy();
  expect(screen.getByText("Recommended MCP servers")).toBeTruthy();
  await waitFor(() => expect(list).toHaveBeenCalledWith("/repo", false));
});

it("expands a skill card inline without a blank 2-column split", async () => {
  list.mockResolvedValue([
    {
      name: "swarm-helper",
      description: "Coordinate parallel workers cleanly.",
      source: "plugin",
      sourceLabel: "built-in",
      agents: ["claude"],
      roots: ["/repo/.claude/skills"],
      dirPath: "/repo/.claude/skills/swarm-helper",
      skillFilePath: "/repo/.claude/skills/swarm-helper/SKILL.md",
      updatedAt: "2026-01-01T00:00:00Z",
      hasExecutables: false,
    },
  ]);
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  const cardButton = await screen.findByRole("button", { name: /swarm-helper/ });
  expect(cardButton.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(cardButton);
  expect(cardButton.getAttribute("aria-expanded")).toBe("true");
  await waitFor(() => expect(detail).toHaveBeenCalledWith("/repo/.claude/skills/swarm-helper"));
  expect(await screen.findByText("Detailed guidance.")).toBeTruthy();
});

it("auto-collapses empty Plugins, avoids blank source badges, and supports keyboard search/tab navigation", async () => {
  list.mockResolvedValue([
    {
      name: "onyx-design-audit",
      description: "Verify semantic type scale and contrast tokens.",
      // Unknown source string simulates custom/project-scoped discovery metadata
      source: "project" as DiscoveredSkill["source"],
      sourceLabel: "project",
      agents: ["claude", "codex"],
      roots: ["/repo/.agents/skills"],
      dirPath: "/repo/.agents/skills/onyx-design-audit",
      skillFilePath: "/repo/.agents/skills/onyx-design-audit/SKILL.md",
      updatedAt: "2026-01-01T00:00:00Z",
      hasExecutables: false,
    },
  ]);
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  const cardButton = await screen.findByRole("button", { name: /onyx-design-audit/ });
  expect(cardButton).toBeTruthy();

  // Empty Plugins section auto-collapses so Skills & Rules leads cleanly.
  expect(within(screen.getByRole("region", { name: "Plugins" })).getByRole("button", { name: /^Plugins/ }).getAttribute("aria-expanded")).toBe("false");
  expect(within(screen.getByRole("region", { name: "Skills & Rules" })).getByRole("button", { name: /^Skills & Rules/ }).getAttribute("aria-expanded")).toBe("true");

  // Source badge renders readable fallback text rather than an empty pill.
  const badge = screen.getByTestId("skill-source-badge");
  expect(badge.textContent?.trim()).toBe("Project");

  // '/' focuses search, unmatched query shows borderless empty state with Reset filters, Escape clears search.
  const search = screen.getByLabelText("Search customizations") as HTMLInputElement;
  fireEvent.keyDown(window, { key: "/" });
  expect(document.activeElement).toBe(search);
  fireEvent.change(search, { target: { value: "nonexistent-skill" } });
  expect(screen.getByTestId("customizations-empty-filter")).toBeTruthy();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(search.value).toBe("");
  expect(await screen.findByRole("button", { name: /onyx-design-audit/ })).toBeTruthy();

  // ArrowLeft / ArrowRight switch Marketplace | Installed tabs cleanly.
  const installedTab = screen.getByRole("tab", { name: "Installed" });
  installedTab.focus();
  fireEvent.keyDown(installedTab, { key: "ArrowLeft" });
  expect(screen.getByRole("tab", { name: "Marketplace" }).getAttribute("aria-selected")).toBe("true");
  fireEvent.keyDown(screen.getByRole("tab", { name: "Marketplace" }), { key: "ArrowRight" });
  expect(installedTab.getAttribute("aria-selected")).toBe("true");
});

it("extracts project basename cleanly from Windows backslash paths in empty state", async () => {
  list.mockResolvedValue([]);
  render(<TooltipProvider><SkillsView projectPath="C:\\Users\\Dev\\onyx-app" initialAgent={null} /></TooltipProvider>);
  expect(await screen.findByText(/No skills or plugins discovered yet for onyx-app\./)).toBeTruthy();
});
