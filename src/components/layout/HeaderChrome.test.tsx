import { readFileSync } from "node:fs";
import { join } from "node:path";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { setPrefs } from "@/lib/prefs";
import { HEADER_ICON_BUTTON, HeaderPanelToggle } from "./HeaderChrome";
import { NavigationButtons } from "./NavigationButtons";

afterEach(() => {
  cleanup();
  setPrefs({ animations: true });
});

const here = join(process.cwd(), "src/components/layout");

describe("one title strip icon button", () => {
  it("is 28px square, with one radius, one hover token and a ring drawn inside it", () => {
    for (const part of ["size-7", "rounded-md", "hover:bg-surface-hover", "focus-visible:ring-2", "focus-visible:ring-inset"]) {
      expect(HEADER_ICON_BUTTON.split(" ")).toContain(part);
    }
  });

  it("draws Back and Forward like it, named in the app's tooltip with their keys rather than the system's", async () => {
    render(<TooltipProvider><NavigationButtons /></TooltipProvider>);
    for (const name of ["Back", "Forward"]) {
      const button = screen.getByRole("button", { name });
      expect(button.hasAttribute("title")).toBe(false);
      expect(button.className).toContain("size-7");
      expect(button.className).toContain("rounded-md");
      expect(button.className).not.toContain("rounded-full");
    }
    fireEvent.focus(screen.getByRole("button", { name: "Back" }));
    expect((await screen.findByRole("tooltip")).textContent).toContain("Back");
  });

  it("is the sidebar title strip's button too: Home, Search and Hide sidebar share it", () => {
    const source = readFileSync(join(here, "SidebarTitlebar.tsx"), "utf8");
    const strip = source.slice(source.indexOf("export function SidebarTitlebar"), source.indexOf("// ---- Mark All as Read"));
    expect(strip.match(/HEADER_ICON_BUTTON/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(strip).not.toContain("rounded-lg");
  });

  it("ends the fallback panel's strip with Hide panel at the corner spot: the same button, 8px in from the edge", () => {
    const source = readFileSync(join(here, "../session/SessionView.tsx"), "utf8");
    const host = source.slice(source.indexOf("function CloudPanelPlaceholder"), source.indexOf("function CloudPanelHost"));
    const strip = host.slice(host.indexOf("data-tauri-drag-region"), host.indexOf("<WindowControls"));
    expect(strip).toContain("gap-0.5");
    expect(strip).toContain("pr-2");
    expect(strip).toContain('label="Hide panel"');
    expect(strip).toContain('shortcut="app.togglePanel"');
    expect(strip).toContain("className={HEADER_ICON_BUTTON}");
    // Its label says what it does; it is no pressed toggle ("Hide panel, pressed").
    expect(strip).not.toContain("aria-pressed");
  });
});

function PanelHarness() {
  const [open, setOpen] = useState(false);
  return (
    <TooltipProvider>
      <HeaderPanelToggle panelOpen={open} onToggle={() => setOpen(true)} />
      {open && (
        <aside data-right-panel="">
          <button type="button" data-testid="right-panel-close" onClick={() => setOpen(false)}>Hide panel</button>
        </aside>
      )}
    </TooltipProvider>
  );
}

describe("the header's Show panel button", () => {
  it("is named Show panel, with no aria-pressed beside it", () => {
    render(<PanelHarness />);
    expect(screen.getByRole("button", { name: "Show panel" }).hasAttribute("aria-pressed")).toBe(false);
  });

  it("hands focus to the panel's Hide panel button as it folds away", async () => {
    render(<PanelHarness />);
    const show = screen.getByRole("button", { name: "Show panel" });
    show.focus();
    fireEvent.click(show);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("right-panel-close")));
  });

  it("folds with motion unless the system asks for less, whether or not the raccoon is hidden", () => {
    act(() => setPrefs({ animations: true }));
    const view = render(<PanelHarness />);
    const slot = () => screen.getByTestId("header-panel-toggle-slot");
    expect(slot().className).toContain("duration-(--duration-panel)");
    act(() => setPrefs({ animations: false }));
    expect(slot().className).toContain("duration-(--duration-panel)");
    view.unmount();
    act(() => setPrefs({ animations: true }));
    const matchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
    try {
      render(<PanelHarness />);
      expect(slot().className).not.toContain("duration-(--duration-panel)");
    } finally {
      window.matchMedia = matchMedia;
    }
  });
});
