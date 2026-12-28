import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";

vi.mock("@/components/layout/WindowControls", () => ({ WindowControls: () => <div data-testid="window-controls"><button type="button">Minimize</button><button type="button">Close window</button></div> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null), convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const { SettingsPage } = await import("./SettingsPage");
afterEach(cleanup);

it("reaches the window's buttons with Tab from the end of Settings, and says when it is on screen", () => {
  const onDrawn = vi.fn();
  const view = render(<TooltipProvider><SettingsPage onBack={vi.fn()} onDrawn={onDrawn} /></TooltipProvider>);
  expect(onDrawn).toHaveBeenLastCalledWith(true);

  const minimize = screen.getByRole("button", { name: "Minimize" });
  minimize.focus();
  // Before the first comes the last, and after the last the first again.
  fireEvent.keyDown(minimize, { key: "Tab", shiftKey: true });
  const last = document.activeElement!;
  expect(screen.getByRole("dialog", { name: "Settings" }).contains(last)).toBe(true);
  fireEvent.keyDown(last, { key: "Tab" });
  expect(document.activeElement).toBe(minimize);

  view.unmount();
  expect(onDrawn).toHaveBeenLastCalledWith(false);
});
