import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEntry } from "@/types/session";
import type { DashboardState } from "@/lib/dashboard";
import { AgentCard } from "./AgentCard";

afterEach(cleanup);

const session: SessionEntry = {
  id: "s1",
  projectPath: "/repos/api",
  cwd: "/repos/api",
  worktreeRemoved: false,
  title: "Fix login",
  created: "2026-10-01T00:00:00.000Z",
  modified: "2026-10-01T00:00:00.000Z",
  archived: false,
  pinned: false,
  tabs: [{ id: "t1", harness: "claude", model: "", permissionMode: "auto", status: "in_progress", created: "x", modified: "x" }],
  activeTab: "t1",
};

function card(column: DashboardState) {
  return render(<AgentCard session={session} column={column} agentName="Claude Code" focused={false} onFocus={() => {}} />);
}

describe("an agent card's status", () => {
  it("draws a working card's status as the working pinwheel, once, and nothing on the card pulses", () => {
    const { container } = card("working");
    expect(container.querySelectorAll('[data-status-pinwheel="working"]')).toHaveLength(1);
    expect(container.querySelector("[class*='animate-pulse']")).toBeNull();
  });

  it("keeps every column's leading stripe still", () => {
    for (const column of ["needs", "working", "done", "not-started"] as const) {
      const { container, unmount } = card(column);
      expect(container.querySelector("[class*='animate-pulse']"), column).toBeNull();
      unmount();
    }
  });
});
