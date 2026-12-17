import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderIconStack, uniqueProviderStack } from "@/components/layout/SidebarRows";
import { partitionProviderTabs, ProviderHandoffDivider, SessionProviderBar } from "./SessionProviderTimeline";
import type { TabEntry } from "@/types/session";

afterEach(cleanup);

function makeTab(id: string, harness: string, model: string, created: string, title?: string): TabEntry {
  return {
    id,
    harness,
    model,
    permissionMode: "default",
    title,
    status: "idle",
    created,
    modified: created,
  };
}

describe("ProviderIconStack & SessionProviderTimeline", () => {
  it("deduplicates providers chronologically and keeps the active provider on top of the overlapping stack", () => {
    const tabs = [
      makeTab("t1", "claude", "claude-sonnet-4-6", "2026-12-01T10:00:00Z"),
      makeTab("t2", "antigravity", "gemini-3.1-pro", "2026-12-01T10:05:00Z"),
      makeTab("t3", "claude", "claude-opus-4-6", "2026-12-01T10:10:00Z"),
    ];
    // Active tab is t2 (antigravity) -> antigravity moves to the front/top (last in stack).
    expect(uniqueProviderStack(tabs, "t2")).toEqual(["claude", "antigravity"]);

    render(<ProviderIconStack providers={["claude", "antigravity", "codex"]} selected />);
    const stack = screen.getByTestId("provider-icon-stack");
    expect(stack.getAttribute("data-providers")).toBe("claude,antigravity,codex");
    expect(stack.getAttribute("title")).toBe("Claude → Antigravity → Codex (active)");
    expect(stack.querySelectorAll('svg[data-agent-icon="brand"]')).toHaveLength(3);
  });

  it("handles 4+ providers in sidebar with 3 overlapping icons plus a clickable +N popover listing all providers", async () => {
    render(<ProviderIconStack providers={["claude", "antigravity", "codex", "cursor", "gemini"]} selected />);
    const stack = screen.getByTestId("provider-icon-stack");
    expect(stack.querySelectorAll('svg[data-agent-icon="brand"]')).toHaveLength(3);
    expect(stack.getAttribute("title")).toBe("5 providers: Claude → Antigravity → Codex → Cursor → Gemini CLI (active)");

    const overflow = screen.getByTestId("provider-icon-overflow");
    expect(overflow.textContent).toBe("+2");

    fireEvent.pointerDown(overflow, { button: 0, ctrlKey: false });
    const menu = await screen.findByTestId("provider-icon-overflow-menu");
    expect(menu.textContent).toContain("5 providers used");
    expect(menu.textContent).toContain("Claude");
    expect(menu.textContent).toContain("Antigravity");
    expect(menu.textContent).toContain("Codex");
    expect(menu.textContent).toContain("Cursor");
    expect(menu.textContent).toContain("Gemini CLI");
    expect(menu.textContent).toContain("Active");
  });

  it("renders SessionProviderBar in chronological order with close actions and ProviderHandoffDivider", () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    const t1 = makeTab("t1", "claude", "claude-sonnet-4-6", "2026-12-01T10:00:00Z", "Initial analysis");
    const t2 = makeTab("t2", "antigravity", "gemini-3.1-pro", "2026-12-01T10:05:00Z");

    render(
      <>
        <SessionProviderBar tabs={[t2, t1]} activeTabId="t2" onSelectTab={onSelect} onCloseTab={onClose} />
        <ProviderHandoffDivider fromTab={t1} toTab={t2} onSwitchToSource={() => onSelect(t1.id)} />
      </>,
    );

    const pills = screen.getAllByTestId("session-provider-pill");
    expect(pills).toHaveLength(2);
    expect(pills[0].getAttribute("data-provider")).toBe("claude");
    expect(pills[1].getAttribute("data-provider")).toBe("antigravity");
    expect(pills[1].getAttribute("aria-selected")).toBe("true");

    fireEvent.click(pills[0]);
    expect(onSelect).toHaveBeenCalledWith("t1");

    fireEvent.click(screen.getByRole("button", { name: "Close Initial analysis" }));
    expect(onClose).toHaveBeenCalledWith("t1");

    const divider = screen.getByTestId("provider-handoff-divider");
    expect(divider.textContent).toContain("Claude");
    expect(divider.textContent).toContain("Switched to Antigravity");
  });

  it("collapses 4+ switches in SessionProviderBar into a +N more dropdown while keeping start, active, and latest visible", async () => {
    const onSelect = vi.fn();
    const tabs = [
      makeTab("t1", "claude", "claude-sonnet-4-6", "2026-12-01T10:00:00Z"),
      makeTab("t2", "antigravity", "gemini-3.1-pro", "2026-12-01T10:05:00Z"),
      makeTab("t3", "codex", "gpt-5.4", "2026-12-01T10:10:00Z"),
      makeTab("t4", "cursor", "cursor-fast", "2026-12-01T10:15:00Z"),
      makeTab("t5", "gemini", "gemini-2.5-pro", "2026-12-01T10:20:00Z"),
    ];

    // When middle tab t3 (codex) is active, keep t1 (first), t3 (active), and t5 (latest) visible; hide t2 and t4.
    const partitioned = partitionProviderTabs(tabs, "t3");
    expect(partitioned.leading.map((t) => t.id)).toEqual(["t1"]);
    expect(partitioned.hidden.map((t) => t.id)).toEqual(["t2", "t4"]);
    expect(partitioned.trailing.map((t) => t.id)).toEqual(["t3", "t5"]);

    render(<SessionProviderBar tabs={tabs} activeTabId="t3" onSelectTab={onSelect} />);
    const visiblePills = screen.getAllByTestId("session-provider-pill");
    expect(visiblePills.map((p) => p.getAttribute("data-tab-id"))).toEqual(["t1", "t3", "t5"]);

    const overflow = screen.getByTestId("session-provider-overflow");
    expect(overflow.textContent).toContain("+2 more");

    fireEvent.pointerDown(overflow, { button: 0, ctrlKey: false });
    const menu = await screen.findByTestId("session-provider-overflow-menu");
    expect(menu.textContent).toContain("Antigravity");
    expect(menu.textContent).toContain("Cursor");
    fireEvent.click(screen.getAllByTestId("session-provider-overflow-item")[0]);
    expect(onSelect).toHaveBeenCalledWith("t2");
  });

  it("switches tabs deterministically even when a hidden prior segment exists in DOM, and stays usable when showIcons is false", () => {
    const onSelect = vi.fn();
    const tabs = [
      makeTab("t1", "claude", "claude-sonnet-4-6", "2026-12-01T10:00:00Z"),
      makeTab("t2", "codex", "gpt-5.4", "2026-12-01T10:05:00Z"),
    ];
    render(
      <div>
        <div className="hidden">
          <section data-provider-segment="t1" />
        </div>
        <SessionProviderBar tabs={tabs} activeTabId="t2" showIcons={false} onSelectTab={onSelect} />
      </div>,
    );
    const pills = screen.getAllByTestId("session-provider-pill");
    expect(pills).toHaveLength(2);
    fireEvent.click(pills[0]);
    expect(onSelect).toHaveBeenCalledWith("t1");
  });
});
