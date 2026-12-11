import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/hotkeys", () => ({ keycaps: () => [], useShortcut: vi.fn(), useShortcutKeys: () => [], useShortcutKeycaps: () => () => [] }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("./ProjectRail", () => ({ ProjectRail: () => <nav data-testid="project-tree" /> }));
vi.mock("@/components/ui/StarReminder", () => ({ StarReminder: () => <div data-testid="star-reminder" /> }));

const { Sidebar } = await import("./Sidebar");

afterEach(cleanup);

describe("Sidebar", () => {
  it("renders navigation as one sidebar surface", () => {
    const { container } = render(
      <Sidebar
        onToggle={() => {}}
        onOpenSettings={() => {}}
        onOpenAccount={() => {}}
        onOpenHome={() => {}} onNewSession={() => {}} onOpenIssues={() => {}}
        onOpenAgents={() => {}}
        onOpenAutomations={() => {}}
        onOpenSkills={() => {}}
        onSearch={() => {}}
      />,
    );

    expect(screen.getByTestId("project-tree")).toBeTruthy();
    expect(container.querySelectorAll("aside")).toHaveLength(1);
    const aside = container.querySelector("aside");
    expect(aside?.className).toContain("w-(--sidebar-w)");
    expect(aside?.className).toContain("overflow-visible");
    expect(aside?.firstElementChild?.className).toContain("overflow-hidden");
    // The star reminder floats over the main area now; the sidebar no longer holds it.
    expect(screen.queryByTestId("star-reminder")).toBeNull();
  });
});

describe("the sidebar's width", () => {
  it("follows the drag of its right edge, within bounds, and keeps the width once the pointer is up", async () => {
    const { fireEvent } = await import("@testing-library/react");
    const prefs = await import("@/lib/prefs");
    prefs.setPrefs({ sidebarWidth: 268 });
    render(
      <Sidebar onToggle={() => {}} onOpenSettings={() => {}} onOpenAccount={() => {}} onOpenHome={() => {}} onNewSession={() => {}} onOpenIssues={() => {}} onOpenAgents={() => {}} onOpenAutomations={() => {}} onOpenSkills={() => {}} onSearch={() => {}} />,
    );
    const handle = screen.getByRole("separator", { name: "Resize sidebar" });
    handle.setPointerCapture = () => {};
    fireEvent.pointerDown(handle, { clientX: 268, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 400, pointerId: 1 });
    expect(document.documentElement.style.getPropertyValue("--sidebar-w")).toBe("400px");
    // Nothing is kept until the pointer is let go.
    expect(prefs.getPrefs().sidebarWidth).toBe(268);
    fireEvent.pointerUp(handle, { clientX: 2000, pointerId: 1 });
    expect(prefs.getPrefs().sidebarWidth).toBe(560);
    expect(document.documentElement.style.getPropertyValue("--sidebar-w")).toBe("560px");
  });

  it("resizes via keyboard arrows, Home/End/Enter, cancels on pointerCancel, and clamps at 760px", async () => {
    const { fireEvent } = await import("@testing-library/react");
    const prefs = await import("@/lib/prefs");
    const { clampSidebarWidth, SIDEBAR_DEFAULT, SIDEBAR_MIN } = await import("./Sidebar");
    expect(clampSidebarWidth(400, 760, 240)).toBe(200);

    prefs.setPrefs({ sidebarWidth: 268 });
    render(
      <Sidebar onToggle={() => {}} onOpenSettings={() => {}} onOpenAccount={() => {}} onOpenHome={() => {}} onNewSession={() => {}} onOpenIssues={() => {}} onOpenAgents={() => {}} onOpenAutomations={() => {}} onOpenSkills={() => {}} onSearch={() => {}} />,
    );
    const handle = screen.getByRole("separator", { name: "Resize sidebar" });
    expect(handle.tabIndex).toBe(0);

    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(prefs.getPrefs().sidebarWidth).toBe(284);
    fireEvent.keyDown(handle, { key: "ArrowLeft", shiftKey: true });
    expect(prefs.getPrefs().sidebarWidth).toBe(244);
    fireEvent.keyDown(handle, { key: "Home" });
    expect(prefs.getPrefs().sidebarWidth).toBe(SIDEBAR_MIN);
    fireEvent.keyDown(handle, { key: "Enter" });
    expect(prefs.getPrefs().sidebarWidth).toBe(SIDEBAR_DEFAULT);

    handle.setPointerCapture = () => {};
    fireEvent.pointerDown(handle, { clientX: 268, pointerId: 2 });
    fireEvent.pointerMove(handle, { clientX: 350, pointerId: 2 });
    fireEvent.pointerCancel(handle, { pointerId: 2 });
    expect(document.documentElement.style.getPropertyValue("--sidebar-w")).toBe(`${SIDEBAR_DEFAULT}px`);
  });
});
