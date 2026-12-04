import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SkillsView } from "./SkillsView";

const list = vi.hoisted(() => vi.fn(async () => []));
vi.mock("@/lib/api", async (original) => ({ ...(await original<typeof import("@/lib/api")>()), skills: { list } }));
afterEach(cleanup);

it("offers a refresh in the empty reader using the existing discovery flow", async () => {
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  const heading = screen.getByRole("heading", { name: "Skills", level: 2 });
  expect(heading).toBeTruthy();
  await waitFor(() => expect(list).toHaveBeenCalledWith("/repo", false));
  const pane = heading.parentElement!;
  fireEvent.click(pane.querySelector("button")!);
  await waitFor(() => expect(list).toHaveBeenCalledWith("/repo", true));
});

it("renders Customizations with Installed and Browse tabs and Skills, Plugins, and MCP categories", async () => {
  render(<TooltipProvider><SkillsView projectPath="/repo" initialAgent={null} /></TooltipProvider>);
  expect(screen.getByRole("heading", { name: "Customizations", level: 1 })).toBeTruthy();
  const installedTab = screen.getByRole("tab", { name: /Installed/ });
  const browseTab = screen.getByRole("tab", { name: "Browse" });
  expect(installedTab.getAttribute("aria-selected")).toBe("true");
  expect(browseTab.getAttribute("aria-selected")).toBe("false");
  expect(screen.getByRole("button", { name: /^Skills/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^Plugins/ })).toBeTruthy();
  expect(screen.getByRole("button", { name: /^MCP/ })).toBeTruthy();

  fireEvent.click(browseTab);
  expect(browseTab.getAttribute("aria-selected")).toBe("true");
  expect(screen.getByTestId("customizations-browse")).toBeTruthy();
  expect(screen.getByText("Recommended MCP servers")).toBeTruthy();
  await waitFor(() => expect(list).toHaveBeenCalledWith("/repo", false));
});
