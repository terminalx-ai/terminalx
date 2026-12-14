import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StatusGroups } from "./StatusGroups";
import type { SessionEntry, TabStatus } from "@/types/session";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue({}) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

afterEach(() => {
  cleanup();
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

    // Each header has chevron first followed by its colored status icon.
    const expectedColors = ["text-warning", "text-accent", "text-info", "text-faint"];
    groups.forEach((group, index) => {
      const svgs = group.querySelectorAll("button[aria-expanded] > svg");
      expect(svgs).toHaveLength(2);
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
});
