import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useContext } from "react";
import { ActivityList, SidebarRowShapeContext, StatusGroups } from "./StatusGroups";
import type { SessionEntry, TabStatus } from "@/types/session";
import { setPrefs } from "@/lib/prefs";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue({}) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

afterEach(() => {
  cleanup();
  setPrefs({ sidebarSections: {} });
});

const tab = (status: TabStatus, extra: Partial<SessionEntry["tabs"][number]> = {}) => ({
  id: `${status}-tab`,
  harness: "claude",
  model: "",
  permissionMode: "auto",
  created: "",
  modified: "",
  status,
  ...extra,
});

const session = (id: string, extra: Partial<SessionEntry> = {}): SessionEntry => ({
  id,
  title: `Session ${id}`,
  projectPath: "/a",
  cwd: "/a",
  created: "2026-01-01",
  modified: "2026-01-01",
  pinned: false,
  archived: false,
  worktreeRemoved: false,
  tabs: [],
  ...extra,
});

const idleMany = (n: number) => Array.from({ length: n }, (_, i) => session(`idle-${i + 1}`, { tabs: [tab("idle")] }));
const Row = ({ row }: { row: SessionEntry }) => {
  const shape = useContext(SidebarRowShapeContext);
  return <li data-shape={shape ?? "none"}><button type="button">{row.title}</button></li>;
};
const visibleRows = () => screen.queryAllByRole("button", { name: /^Session / }).map((row) => row.textContent);

describe("StatusGroups", () => {
  it("renders the 4 live runtime status groups in priority order with distinct icons and colors", () => {
    const rows = [
      session("idle-1", { manualStatus: "in_review", tabs: [tab("idle")] }),
      session("unread-1", { tabs: [tab("completed")] }),
      session("running-1", { tabs: [tab("idle")], rowStatus: { tabs: [{ status: "idle", activity: "background" }] } }),
      session("needs-1", { tabs: [tab("idle")], rowStatus: { tabs: [{ status: "idle", activity: "needs_permission" }] } }),
    ];

    const { container } = render(
      <ul>
        <StatusGroups sessions={rows}>{(row) => <li key={row.id}>{row.title}</li>}</StatusGroups>
      </ul>,
    );

    const groups = [...container.querySelectorAll("[data-status-group]")];
    expect(groups.map((node) => node.getAttribute("data-status-group"))).toEqual([
      "needs_attention",
      "running",
      "unread",
      "idle",
    ]);

    expect(screen.getByRole("button", { name: "Needs attention 1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Running 1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Unread 1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Idle 1" })).toBeTruthy();

    // Never renders legacy manual workflow status headers.
    for (const legacy of ["Backlog", "In progress", "In review", "Done", "Canceled"]) {
      expect(screen.queryByRole("button", { name: new RegExp(`^${legacy}`) })).toBeNull();
    }

    // Each header leads with the fold chevron, then its colored status icon.
    const expectedColors = ["text-warning", "text-accent", "text-info", "text-faint"];
    groups.forEach((group, index) => {
      const svgs = group.querySelectorAll("button[aria-expanded] > svg");
      expect(svgs).toHaveLength(2);
      expect(svgs[0].getAttribute("data-testid")).toBe("status-group-fold");
      expect(svgs[1].getAttribute("class")).toContain(expectedColors[index]);
    });
    // The running header is the working status mark, never a spinning loader.
    expect(groups[1].querySelector("button[aria-expanded] > svg[data-status-pinwheel='working']")).toBeTruthy();
    expect(groups[1].querySelector(".animate-spin")).toBeNull();
  });

  it("omits empty groups", () => {
    const rows = [session("only-running", { tabs: [tab("in_progress")] })];
    const { container } = render(
      <ul>
        <StatusGroups sessions={rows}>{(row) => <li key={row.id}>{row.title}</li>}</StatusGroups>
      </ul>,
    );

    expect([...container.querySelectorAll("[data-status-group]")].map((n) => n.getAttribute("data-status-group"))).toEqual([
      "running",
    ]);
  });

  const idleRows = () => [session("idle-1", { tabs: [tab("idle")] }), session("idle-2", { tabs: [tab("idle")] })];
  const mountIdle = (props: { filtered?: boolean; activeId?: string | null; onAdd?: () => void } = {}) =>
    render(
      <ul>
        <StatusGroups sessions={idleRows()} {...props}>{(row) => <li key={row.id}><button type="button">{row.title}</button></li>}</StatusGroups>
      </ul>,
    );

  it("leads the header with the fold chevron and ends it with the count, the label truncating between them", () => {
    mountIdle();
    const header = screen.getByRole("button", { name: "Idle 2" });
    const parts = [...header.children];
    const chevron = parts[0];
    expect(chevron?.getAttribute("data-testid")).toBe("status-group-fold");
    expect(chevron?.getAttribute("class")).toContain("transition-transform");
    expect(chevron?.getAttribute("class")).toContain("duration-200");
    expect(parts.at(-1)?.getAttribute("data-testid")).toBe("status-group-count");
    expect(parts.at(-1)?.getAttribute("class")).toContain("shrink-0");
    const label = header.querySelector("[data-status-group-label]")!;
    expect(label.className).toContain("min-w-0");
    expect(label.className).toContain("truncate");
    // Expanded, the chevron points down; folded, it turns -90°.
    expect(chevron?.getAttribute("class")).not.toContain("-rotate-90");
    fireEvent.click(header);
    expect(header.querySelector("[data-testid='status-group-fold']")?.getAttribute("class")).toContain("-rotate-90");
  });

  it("swaps the count for the new-session + in the same slot on hover, without changing the header's width", () => {
    const onAdd = vi.fn();
    mountIdle({ onAdd });
    const header = screen.getByRole("button", { name: "Idle 2" });
    const count = within(header).getByTestId("status-group-count");
    // The count fades on hover and focus but keeps its box…
    expect(count.className).toContain("group-hover/row:opacity-0");
    expect(count.className).toContain("group-focus-within/row:opacity-0");
    expect(count.className).toContain("min-w-6");
    // …and the + sits over that box, out of flow, so nothing moves.
    const add = screen.getByRole("button", { name: "New session (Idle)" });
    expect(header.contains(add)).toBe(false);
    expect(add.className).toContain("absolute");
    expect(add.className).toContain("size-6");
    // The count is the header's last part, so the + sits at the header's own right padding.
    expect(add.className).toContain("right-2.5");
    expect(add.className).toContain("invisible");
    expect(add.className).toContain("group-hover/row:visible");
    fireEvent.click(add);
    expect(onAdd).toHaveBeenCalledTimes(1);
    // Without an add action the count never hides.
    cleanup();
    mountIdle();
    expect(within(screen.getByRole("button", { name: "Idle 2" })).getByTestId("status-group-count").className).not.toContain("opacity-0");
  });

  it("folds with the animated grid wrapper instead of unmounting its rows", () => {
    const { container } = mountIdle();
    const fold = container.querySelector<HTMLElement>("[data-testid='status-group-rows']")!;
    expect(fold.className).toContain("grid-rows-[1fr]");
    expect(fold.hasAttribute("inert")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Idle 2" }));
    expect(fold.className).toContain("grid-rows-[0fr]");
    expect(fold.getAttribute("aria-hidden")).toBe("true");
    expect(fold.hasAttribute("inert")).toBe(true);
    // Still mounted, only hidden: the fold can animate both ways.
    expect(within(fold).getByText("Session idle-1", { selector: "button" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Session idle-1" })).toBeNull();
  });

  it("opens a collapsed group while a filter is active", () => {
    setPrefs({ sidebarSections: { "status:local:idle": "collapsed" } });
    const { container, rerender } = mountIdle();
    expect(screen.getByRole("button", { name: "Idle 2" }).getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("[data-testid='status-group-rows']")?.hasAttribute("inert")).toBe(true);
    rerender(
      <ul>
        <StatusGroups sessions={idleRows()} filtered>{(row) => <li key={row.id}><button type="button">{row.title}</button></li>}</StatusGroups>
      </ul>,
    );
    expect(screen.getByRole("button", { name: "Idle 2" }).getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("[data-testid='status-group-rows']")?.hasAttribute("inert")).toBe(false);
    expect(screen.getByRole("button", { name: "Session idle-1" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Session idle-2" })).toBeTruthy();
  });

  it("keeps the open session's row visible in a collapsed group", () => {
    setPrefs({ sidebarSections: { "status:local:idle": "collapsed" } });
    mountIdle({ activeId: "idle-2" });
    expect(screen.getByRole("button", { name: "Idle 2" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: "Session idle-2" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Session idle-1" })).toBeNull();
    // Drawn once only, never also inside the fold.
    expect(screen.getAllByText("Session idle-2")).toHaveLength(1);
    // Unfolded, it goes back among its group's rows, in order.
    act(() => fireEvent.click(screen.getByRole("button", { name: "Idle 2" })));
    expect(screen.getAllByRole("button", { name: /^Session idle-/ }).map((row) => row.textContent)).toEqual(["Session idle-1", "Session idle-2"]);
  });

  it("spaces groups with a bottom margin only, none after the last", () => {
    const rows = [session("running-1", { tabs: [tab("in_progress")] }), ...idleRows()];
    const { container } = render(
      <ul>
        <StatusGroups sessions={rows}>{(row) => <li key={row.id}>{row.title}</li>}</StatusGroups>
      </ul>,
    );
    for (const group of container.querySelectorAll("[data-status-group]")) {
      expect(group.className).toContain("mb-2.5");
      expect(group.className).toContain("last:mb-0");
      expect(group.className).not.toMatch(/\bmt-2\b/);
      expect(group.querySelector("div")?.className).not.toMatch(/\bmt-2\b/);
    }
  });


  it("shows the first 10 idle rows, then a quiet Show N more that folds the rest open and back", () => {
    const { container } = render(<ul><StatusGroups sessions={idleMany(13)}>{(row) => <Row key={row.id} row={row} />}</StatusGroups></ul>);
    expect(visibleRows()).toHaveLength(10);
    const more = screen.getByRole("button", { name: "Show 3 more" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    const extra = container.querySelector<HTMLElement>("[data-testid='status-group-more-rows']")!;
    expect(extra.hasAttribute("inert")).toBe(true);
    expect(extra.className).toContain("grid-rows-[0fr]");
    // The soft motion of the panel tokens.
    expect(extra.className).toContain("ease-(--ease-out-soft)");
    expect(extra.className).toContain("duration-(--duration-panel)");
    fireEvent.click(more);
    expect(visibleRows()).toHaveLength(13);
    expect(extra.hasAttribute("inert")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Show less" }));
    expect(visibleRows()).toHaveLength(10);
  });

  it("reveals every idle match past the first 10 while a filter is on, with no Show more", () => {
    const { container } = render(<ul><StatusGroups sessions={idleMany(13)} filtered>{(row) => <Row key={row.id} row={row} />}</StatusGroups></ul>);
    expect(visibleRows()).toHaveLength(13);
    expect(container.querySelector("[data-testid='status-group-more-rows']")?.hasAttribute("inert")).toBe(false);
    expect(screen.queryByRole("button", { name: /^Show \d+ more$/ })).toBeNull();
  });

  it("stills the fold chevron when the system asks for less motion, not when the raccoon is hidden", () => {
    setPrefs({ animations: false });
    try {
      mountIdle();
      expect(screen.getByTestId("status-group-fold").getAttribute("class")).toContain("transition-transform");
    } finally {
      setPrefs({ animations: true });
    }
    cleanup();
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }));
    try {
      mountIdle();
      expect(screen.getByTestId("status-group-fold").getAttribute("class")).not.toContain("transition");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("has no Show more for 10 idle rows or fewer, and none in the other groups", () => {
    render(<ul><StatusGroups sessions={[...idleMany(10), ...Array.from({ length: 12 }, (_, i) => session(`run-${i}`, { tabs: [tab("in_progress")] }))]}>{(row) => <Row key={row.id} row={row} />}</StatusGroups></ul>);
    expect(screen.queryByRole("button", { name: /^Show \d+ more$/ })).toBeNull();
    expect(visibleRows()).toHaveLength(22);
  });

  it("keeps the open session in view when it is past the first 10 idle rows", () => {
    render(<ul><StatusGroups sessions={idleMany(12)} activeId="idle-12">{(row) => <Row key={row.id} row={row} />}</StatusGroups></ul>);
    expect(visibleRows()).toContain("Session idle-12");
    expect(screen.getByRole("button", { name: "Show 1 more" })).toBeTruthy();
    expect(screen.getAllByText("Session idle-12")).toHaveLength(1);
  });

  it("does not mount hidden rows in collapsed groups or behind Show N more until expanded", () => {
    const renderedIds: string[] = [];
    const TrackedRow = ({ row }: { row: SessionEntry }) => {
      renderedIds.push(row.id);
      return <Row row={row} />;
    };

    // Idle group starts open, but rows 11..25 behind Show 15 more must not mount until expanded.
    const { container } = render(<ul><StatusGroups sessions={idleMany(25)}>{(row) => <TrackedRow key={row.id} row={row} />}</StatusGroups></ul>);
    expect(renderedIds).toHaveLength(10);
    expect(container.querySelectorAll("[data-testid='status-group-more-rows'] [data-shape]")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Show 15 more" }));
    expect(container.querySelectorAll("[data-shape]")).toHaveLength(25);
    expect(visibleRows()).toHaveLength(25);

    // Collapsed status group mounts zero rows inside its fold until expanded.
    cleanup();
    renderedIds.length = 0;
    setPrefs({ sidebarSections: { "status:local:idle": "collapsed" } });
    const collapsed = render(<ul><StatusGroups sessions={idleMany(5)}>{(row) => <TrackedRow key={row.id} row={row} />}</StatusGroups></ul>);
    expect(renderedIds).toHaveLength(0);
    expect(collapsed.container.querySelectorAll("[data-shape]")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Idle 5" }));
    expect(collapsed.container.querySelectorAll("[data-shape]")).toHaveLength(5);
    expect(visibleRows()).toHaveLength(5);
  });

  it("draws two-line rows in Needs attention, Running and Unread, one-line rows in Idle", () => {
    const rows = [
      session("needs-1", { tabs: [tab("idle")], rowStatus: { tabs: [{ status: "idle", activity: "needs_permission" }] } }),
      session("running-1", { tabs: [tab("in_progress")] }),
      session("unread-1", { tabs: [tab("completed")] }),
      session("idle-1", { tabs: [tab("idle")] }),
    ];
    const { container } = render(<ul><StatusGroups sessions={rows}>{(row) => <Row key={row.id} row={row} />}</StatusGroups></ul>);
    const shapeIn = (status: string) => [...container.querySelectorAll(`[data-status-group="${status}"] [data-shape]`)].map((row) => row.getAttribute("data-shape"));
    expect(shapeIn("needs_attention")).toEqual(["two"]);
    expect(shapeIn("running")).toEqual(["two"]);
    expect(shapeIn("unread")).toEqual(["two"]);
    expect(shapeIn("idle")).toEqual(["one"]);
  });
});

describe("ActivityList", () => {
  it("lists active sessions first as two-line rows, then a folding Idle group of one-line rows", () => {
    const rows = [
      session("idle-1", { tabs: [tab("idle")] }),
      session("running-1", { tabs: [tab("in_progress")] }),
      session("idle-2", { tabs: [tab("idle")] }),
      session("unread-1", { tabs: [tab("completed")] }),
      session("needs-1", { tabs: [tab("idle")], rowStatus: { tabs: [{ status: "idle", activity: "needs_permission" }] } }),
    ];
    const { container } = render(<ul><ActivityList sessions={rows}>{(row) => <Row key={row.id} row={row} />}</ActivityList></ul>);
    const active = container.querySelector<HTMLElement>("[data-active-sessions]")!;
    // Most pressing first, as the status groups order them, with no header of their own.
    expect(within(active).getAllByRole("button").map((row) => row.textContent)).toEqual(["Session needs-1", "Session running-1", "Session unread-1"]);
    expect([...active.querySelectorAll("[data-shape]")].map((row) => row.getAttribute("data-shape"))).toEqual(["two", "two", "two"]);
    // Active rows keep their status marks: they are not in a group that already says it.
    expect(active.closest("[data-status-group]")).toBeNull();
    const idle = container.querySelector<HTMLElement>("[data-status-group='idle']")!;
    expect(active.compareDocumentPosition(idle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(idle).getByRole("button", { name: "Idle 2" }).getAttribute("aria-expanded")).toBe("true");
    expect([...idle.querySelectorAll("[data-shape]")].map((row) => row.getAttribute("data-shape"))).toEqual(["one", "one"]);
    fireEvent.click(within(idle).getByRole("button", { name: "Idle 2" }));
    expect(screen.queryByRole("button", { name: "Session idle-1" })).toBeNull();
    expect(screen.getByRole("button", { name: "Session running-1" })).toBeTruthy();
  });

  it("renders no active block when every session is idle, and no Idle group when none is", () => {
    const { container, rerender } = render(<ul><ActivityList sessions={idleMany(2)}>{(row) => <Row key={row.id} row={row} />}</ActivityList></ul>);
    expect(container.querySelector("[data-active-sessions]")).toBeNull();
    rerender(<ul><ActivityList sessions={[session("running-1", { tabs: [tab("in_progress")] })]}>{(row) => <Row key={row.id} row={row} />}</ActivityList></ul>);
    expect(container.querySelector("[data-status-group='idle']")).toBeNull();
    expect(container.querySelector("[data-active-sessions]")).toBeTruthy();
  });
});
