import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setPrefs } from "@/lib/prefs";
import { AppDestinations } from "./ProjectRail";

vi.mock("./SessionSidebar", () => ({ SessionSidebar: () => null }));
vi.mock("./ChatListSidebar", () => ({ ChatListSidebar: () => null }));
vi.mock("./SessionRowExtras", () => ({ SessionRowData: () => null }));
let sessionView: string = "agents";
vi.mock("@/lib/sessions", () => ({ useSessionStore: () => ({ sessions: [], view: sessionView }) }));
vi.mock("@/lib/automations", () => ({ useAutomationStore: () => ({ automations: [] }) }));
vi.mock("@/lib/cloudDashboard", () => ({ useCloudDashboard: () => [] }));
vi.mock("@/lib/organizationVisibility", () => ({ useOrganizationVisibility: () => ({ visibleIds: [] }) }));

beforeEach(() => {
  sessionView = "agents";
  setPrefs({ shortcuts: {} });
});
afterEach(cleanup);

it("keeps streamlined default destinations (New session, Automations, Customizations) and hides Overview, Issues, and Bots", () => {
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
  expect(labels).toEqual(["New session", "Automations", "Customizations"]);
  // Default top nav hides noisy boxed keycaps while keeping aria-keyshortcuts intact.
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
  expect(overview.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+0");
  expect(overview.textContent).toContain("Ctrl+Shift+0");
  act(() => setPrefs({ shortcuts: { "app.agentDashboard": ["mod+shift+a", "mod+0"] } }));
  expect(overview.getAttribute("aria-keyshortcuts")).toBe("Control+Shift+A Control+0");
  expect(overview.textContent).toContain("Ctrl+Shift+A");
  const unboundCases: Record<string, string[]>[] = [{ "session.tab1": ["mod+shift+0"] }, { "app.agentDashboard": [] }];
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
  expect(buttons).toHaveLength(3);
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
  expect(document.activeElement).toBe(buttons[2]);
  fireEvent.keyDown(buttons[2], { key: "Home" });
  expect(document.activeElement).toBe(buttons[0]);
  fireEvent.keyDown(buttons[0], { key: "ArrowUp" });
  expect(document.activeElement).toBe(buttons[2]);
});

it("highlights active Automations and Customizations destinations cleanly with inset focus rings", () => {
  sessionView = "automations";
  const { rerender } = render(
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
  const automations = screen.getByRole("button", { name: "Automations" });
  expect(automations.getAttribute("aria-pressed")).toBe("true");
  expect(automations.className).toContain("bg-selected");
  expect(automations.className).toContain("font-medium");
  expect(automations.className).toContain("shadow-hairline");
  expect(automations.className).toContain("focus-visible:ring-inset");

  sessionView = "skills";
  rerender(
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
  const customizations = screen.getByRole("button", { name: "Customizations" });
  expect(customizations.getAttribute("aria-pressed")).toBe("true");
  expect(customizations.className).toContain("bg-selected");
  expect(customizations.className).toContain("font-medium");
  expect(screen.getByRole("button", { name: "Automations" }).getAttribute("aria-pressed")).toBe("false");
});
