import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./menu";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";

afterEach(cleanup);

describe("shared menu and popover viewport clamping & scrolling", () => {
  it("clamps DropdownMenuContent and DropdownMenuSubContent height with visible scrollbar classes and never overflow-hidden", async () => {
    render(
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger asChild>
          <button type="button">Open menu</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent data-testid="root-menu">
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-testid="sub-trigger">Models</DropdownMenuSubTrigger>
            <DropdownMenuSubContent data-testid="sub-menu">
              {Array.from({ length: 24 }, (_, i) => (
                <DropdownMenuItem key={i}>Model {i + 1}</DropdownMenuItem>
              ))}
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    const rootMenu = await screen.findByTestId("root-menu");
    expect(rootMenu.className).toContain("overflow-y-auto");
    expect(rootMenu.className).toContain("overscroll-contain");
    expect(rootMenu.className).toContain("scrollbar-thin");
    expect(rootMenu.className).toContain("max-h-[min(var(--radix-dropdown-menu-content-available-height),28rem,calc(100dvh-24px))]");
    expect(rootMenu.className).not.toContain("overflow-hidden");

    fireEvent.keyDown(screen.getByTestId("sub-trigger"), { key: "ArrowRight" });
    const subMenu = await screen.findByTestId("sub-menu");
    expect(subMenu.className).toContain("overflow-y-auto");
    expect(subMenu.className).toContain("overscroll-contain");
    expect(subMenu.className).toContain("scrollbar-thin");
    expect(subMenu.className).toContain("max-h-[min(var(--radix-dropdown-menu-content-available-height),24rem,calc(100dvh-24px))]");
    expect(subMenu.className).not.toContain("overflow-hidden");
  });

  it("scrolls keyboard-focused items into view when a menu overflows", async () => {
    render(
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger asChild>
          <button type="button">Open list</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent data-testid="scroll-menu">
          {Array.from({ length: 20 }, (_, i) => (
            <DropdownMenuItem key={i} data-testid={`item-${i}`}>
              Agent {i + 1}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    const menu = await screen.findByTestId("scroll-menu");
    Object.defineProperty(menu, "scrollHeight", { value: 640, configurable: true });
    Object.defineProperty(menu, "clientHeight", { value: 300, configurable: true });

    const lastItem = screen.getByTestId("item-19");
    const scrollIntoView = vi.fn();
    lastItem.scrollIntoView = scrollIntoView;

    fireEvent.focus(lastItem);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("clamps ContextMenuContent and ContextMenuSubContent height with visible scrollbar classes", async () => {
    render(
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div data-testid="ctx-target">Target</div>
        </ContextMenuTrigger>
        <ContextMenuContent data-testid="ctx-menu">
          <ContextMenuSub>
            <ContextMenuSubTrigger data-testid="ctx-sub-trigger">Actions</ContextMenuSubTrigger>
            <ContextMenuSubContent data-testid="ctx-sub-menu">
              {Array.from({ length: 15 }, (_, i) => (
                <ContextMenuItem key={i}>Action {i + 1}</ContextMenuItem>
              ))}
            </ContextMenuSubContent>
          </ContextMenuSub>
        </ContextMenuContent>
      </ContextMenu>,
    );

    fireEvent.contextMenu(screen.getByTestId("ctx-target"));
    const ctxMenu = await screen.findByTestId("ctx-menu");
    expect(ctxMenu.className).toContain("overflow-y-auto");
    expect(ctxMenu.className).toContain("overscroll-contain");
    expect(ctxMenu.className).toContain("scrollbar-thin");
    expect(ctxMenu.className).toContain("max-h-[min(var(--radix-context-menu-content-available-height),28rem,calc(100dvh-24px))]");
    expect(ctxMenu.className).not.toContain("overflow-hidden");

    fireEvent.keyDown(screen.getByTestId("ctx-sub-trigger"), { key: "ArrowRight" });
    await waitFor(async () => {
      const ctxSub = await screen.findByTestId("ctx-sub-menu");
      expect(ctxSub.className).toContain("overflow-y-auto");
      expect(ctxSub.className).toContain("scrollbar-thin");
      expect(ctxSub.className).toContain("max-h-[min(var(--radix-context-menu-content-available-height),24rem,calc(100dvh-24px))]");
    });
  });

  it("clamps PopoverContent to viewport available height with overscroll containment", async () => {
    render(
      <Popover defaultOpen>
        <PopoverTrigger asChild>
          <button type="button">Details</button>
        </PopoverTrigger>
        <PopoverContent label="Details" data-testid="detail-popover">
          Long content
        </PopoverContent>
      </Popover>,
    );

    const popover = await screen.findByTestId("detail-popover");
    expect(popover.className).toContain("overflow-y-auto");
    expect(popover.className).toContain("overscroll-contain");
    expect(popover.className).toContain("scrollbar-thin");
    expect(popover.className).toContain("max-h-[min(var(--radix-popover-content-available-height),calc(100dvh-24px))]");
  });

  it("overrides Tailwind v4's built-in scrollbar-thin so WebKit paints ::-webkit-scrollbar thumbs", () => {
    const appCss = readFileSync(resolve(process.cwd(), "src/styles/app.css"), "utf8");
    expect(appCss).toMatch(/@utility scrollbar-thin\s*\{\s*scrollbar-width:\s*auto;\s*\}/);
  });

  it("keeps right-aligned submenu trigger values flush beside the chevron without double ml-auto splitting", () => {
    render(
      <DropdownMenu open>
        <DropdownMenuTrigger asChild>
          <button type="button">Open</button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger data-testid="model-row">
              <span>Model</span>
              <span className="ml-auto pl-3 text-xs text-faint">GPT-6.2 Astra</span>
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>GPT-6.2 Astra</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuContent>
      </DropdownMenu>,
    );

    const trigger = screen.getByTestId("model-row");
    const wrapper = trigger.firstElementChild as HTMLElement;
    const chevron = trigger.lastElementChild as SVGElement;
    expect(wrapper.tagName).toBe("SPAN");
    expect(wrapper.className).toContain("flex-1");
    expect(chevron.tagName.toLowerCase()).toBe("svg");
    expect(chevron.getAttribute("class") ?? "").not.toContain("ml-auto");
  });
});
