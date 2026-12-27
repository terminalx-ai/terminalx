import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Button } from "./button";
import { Chip, ChipButton } from "./chip";
import { Segmented, Switch } from "./controls";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./dialog";
import { ScrollArea } from "./scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "./tabs";

afterEach(cleanup);

describe("workbench UI primitives", () => {
  it("renders pill-shaped buttons across variants and sizes", () => {
    render(
      <>
        <Button>Primary</Button>
        <Button variant="secondary" size="sm">Secondary</Button>
        <Button variant="outline" size="icon" aria-label="Settings">S</Button>
      </>,
    );
    expect(screen.getByRole("button", { name: "Primary" }).className).toContain("rounded-[10px]");
    expect(screen.getByRole("button", { name: "Secondary" }).className).toContain("rounded-[");
    expect(screen.getByRole("button", { name: "Settings" }).className).toContain("rounded-[");
  });

  it("renders dialogs with 24px dialog radius and hairline rim", () => {
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Preferences</DialogTitle>
          <DialogDescription>Workbench appearance settings.</DialogDescription>
        </DialogContent>
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Preferences" });
    expect(dialog.className).toContain("rounded-dialog");
    expect(dialog.className).toContain("hairline");
  });

  it("renders pill switches and segmented controls with keyboard navigation", () => {
    const onToggle = vi.fn();
    const onSelect = vi.fn();
    render(
      <>
        <Switch aria-label="Auto-save" checked={false} onCheckedChange={onToggle} />
        <Segmented
          aria-label="Density"
          value="comfortable"
          onChange={onSelect}
          options={[
            { value: "comfortable", label: "Comfortable" },
            { value: "compact", label: "Compact" },
          ]}
        />
      </>,
    );
    const toggle = screen.getByRole("switch", { name: "Auto-save" });
    expect(toggle.className).toContain("rounded-full");
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledWith(true);

    const group = screen.getByRole("radiogroup", { name: "Density" });
    expect(group.className).toContain("rounded-[10px]");
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(onSelect).toHaveBeenCalledWith("compact");
  });

  it("switches pill tabs and renders ScrollArea with persistent scrollbar classes", () => {
    render(
      <>
        <Tabs defaultValue="overview">
          <TabsList>
            <TabsTrigger value="overview">Overview</TabsTrigger>
            <TabsTrigger value="members">Members</TabsTrigger>
          </TabsList>
          <TabsContent value="overview">Overview panel</TabsContent>
          <TabsContent value="members">Members panel</TabsContent>
        </Tabs>
        <ScrollArea data-testid="scroll-thin">Thin content</ScrollArea>
        <ScrollArea data-testid="scroll-visible" scrollbar="visible" orientation="both">
          Wide content
        </ScrollArea>
      </>,
    );

    const list = screen.getByRole("tablist");
    expect(list.className).toContain("rounded-[10px]");
    expect(screen.getByText("Overview panel")).toBeTruthy();

    const membersTab = screen.getByRole("tab", { name: "Members" });
    expect(membersTab.className).toContain("rounded-[8px]");
    fireEvent.mouseDown(membersTab, { button: 0 });
    fireEvent.click(membersTab);
    expect(screen.getByText("Members panel")).toBeTruthy();

    expect(screen.getByTestId("scroll-thin").className).toContain("scrollbar-thin");
    expect(screen.getByTestId("scroll-visible").className).toContain("scrollbar-visible");
    expect(screen.getByTestId("scroll-visible").className).toContain("overflow-auto");
  });

  it("renders pill chips with hairline borders", () => {
    render(
      <>
        <Chip>Read only</Chip>
        <ChipButton>Branch main</ChipButton>
      </>,
    );
    expect(screen.getByText("Read only").className).toContain("rounded-[7px]");
    expect(screen.getByRole("button", { name: "Branch main" }).className).toContain("rounded-[7px]");
  });

  it("defines the token geometry, home glow, and persistent thin scrollbar tokens", () => {
    const tokensCss = readFileSync(resolve(process.cwd(), "src/styles/tokens.css"), "utf8");
    const appCss = readFileSync(resolve(process.cwd(), "src/styles/app.css"), "utf8");

    for (const token of [
      "--card-gap: 8px;",
      "--card-radius: 14px;",
      "--radius-pill: 9999px;",
      "--radius-composer: 18px;",
      "--radius-dialog: 20px;",
      "--home-glow:",
      "inset 0 0 0 0.5px var(--card-edge)",
      "--primary: oklch(1 0 0);",
      "--primary: oklch(0 0 0);",
    ]) {
      expect(tokensCss, token).toContain(token);
    }

    expect(appCss).toContain(".tx-inset-sheet");
    expect(appCss).toContain(".tx-home-glow");
    expect(appCss).toMatch(/@supports not selector\(::-webkit-scrollbar\)\s*\{\s*\.scrollbar-thin/);
  });
});
