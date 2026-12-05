import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setPrefs } from "@/lib/prefs";
import { AppDestinations } from "./ProjectRail";

vi.mock("./SessionSidebar", () => ({ SessionSidebar: () => null }));
vi.mock("./ChatListSidebar", () => ({ ChatListSidebar: () => null }));
vi.mock("./SessionRowExtras", () => ({ SessionRowData: () => null }));
vi.mock("@/lib/sessions", () => ({ useSessionStore: () => ({ sessions: [], view: "agents" }) }));
vi.mock("@/lib/automations", () => ({ useAutomationStore: () => ({ automations: [] }) }));
vi.mock("@/lib/cloudDashboard", () => ({ useCloudDashboard: () => [] }));
vi.mock("@/lib/organizationVisibility", () => ({ useOrganizationVisibility: () => ({ visibleIds: [] }) }));

beforeEach(() => setPrefs({ shortcuts: {} }));
afterEach(cleanup);

it("shows streamlined default destinations (New session, Home, Search, Automations, Customizations) and hides Overview, Issues, and Bots", () => {
  const onOpenSkills = vi.fn();
  render(
    <AppDestinations
      onOpenHome={vi.fn()}
      onNewSession={vi.fn()}
      onSearch={vi.fn()}
      onOpenIssues={vi.fn()}
      onOpenAgents={vi.fn()}
      onOpenAutomations={vi.fn()}
      onOpenSkills={onOpenSkills}
    />,
  );
  const buttons = screen.getAllByRole("button");
  const labels = buttons.map((button) => button.getAttribute("aria-label"));
  expect(labels).toEqual(["New session", "Home", "Search", "Automations", "Customizations"]);
  // Default top nav rows hide noisy boxed keycaps while keeping aria-keyshortcuts intact.
  expect(buttons.every((button) => button.querySelector("kbd") === null)).toBe(true);
  expect(screen.getByRole("button", { name: "New session" }).className).toContain("border-border");
  expect(screen.queryByRole("button", { name: /^Overview/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Issues/ })).toBeNull();
  expect(screen.queryByRole("button", { name: /^Bots/ })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Customizations" }));
  expect(onOpenSkills).toHaveBeenCalledOnce();
});

it("keeps Overview keycaps and ARIA in sync when Overview and nav keycaps visibility are enabled", () => {
  render(
    <AppDestinations
      onOpenHome={vi.fn()}
      onNewSession={vi.fn()}
      onSearch={vi.fn()}
      onOpenIssues={vi.fn()}
      onOpenAgents={vi.fn()}
      onOpenAutomations={vi.fn()}
      onOpenSkills={vi.fn()}
      visibility={{ showOverview: true, showNavKeycaps: true }}
    />,
  );
  const overview = screen.getByRole("button", { name: /^Overview/ });
  expect(overview.getAttribute("aria-keyshortcuts")).toBe("Control+1");
  expect(overview.textContent).toContain("Ctrl+1");
  act(() => setPrefs({ shortcuts: { "app.agentDashboard": ["mod+shift+a", "mod+0"] } }));
  expect(overview.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+A Control+0");
  expect(overview.textContent).toContain("Ctrl+Shift+A");
  const unboundCases: Record<string, string[]>[] = [{ "session.tab1": ["mod+1"] }, { "app.agentDashboard": [] }];
  for (const shortcuts of unboundCases) {
    act(() => setPrefs({ shortcuts }));
    expect(overview.hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(overview.querySelector("kbd")).toBeNull();
  }
});

it("truncates destination labels for narrow widths and supports ArrowDown/ArrowUp/Home/End keyboard navigation", () => {
  render(
    <AppDestinations
      onOpenHome={vi.fn()}
      onNewSession={vi.fn()}
      onSearch={vi.fn()}
      onOpenIssues={vi.fn()}
      onOpenAgents={vi.fn()}
      onOpenAutomations={vi.fn()}
      onOpenSkills={vi.fn()}
    />,
  );
  const toolbar = screen.getByRole("toolbar", { name: "Destinations" });
  const buttons = toolbar.querySelectorAll<HTMLButtonElement>("button");
  expect(buttons).toHaveLength(5);
  for (const button of buttons) {
    const label = button.querySelector("[data-destination-label]");
    expect(label).toBeTruthy();
    expect(label?.className).toContain("min-w-0");
    expect(label?.className).toContain("truncate");
  }

  buttons[0].focus();
  expect(document.activeElement).toBe(buttons[0]);
  fireEvent.keyDown(buttons[0], { key: "ArrowDown" });
  expect(document.activeElement).toBe(buttons[1]);
  fireEvent.keyDown(buttons[1], { key: "End" });
  expect(document.activeElement).toBe(buttons[4]);
  fireEvent.keyDown(buttons[4], { key: "Home" });
  expect(document.activeElement).toBe(buttons[0]);
  fireEvent.keyDown(buttons[0], { key: "ArrowUp" });
  expect(document.activeElement).toBe(buttons[4]);
});
