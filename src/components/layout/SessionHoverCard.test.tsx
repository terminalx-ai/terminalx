import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider, WithTooltip } from "@/components/ui/tooltip";
import type { SessionEntry } from "@/types/session";
import { ThisComputer } from "@/lib/platform";
import type { CloudSessionRow } from "@/lib/cloudSessions";
import { SessionCardBody, SessionHoverCard, cloudSessionCardFacts, sessionCardFacts } from "./SessionHoverCard";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn().mockResolvedValue({}) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

afterEach(cleanup);

const NOW = Date.parse("2026-10-10T12:00:00Z");
const session = (extra: Partial<SessionEntry> = {}): SessionEntry => ({
  id: "one",
  title: "Approve the migration plan for the settings store before release",
  projectPath: "/repos/web",
  cwd: "/repos/web",
  created: "2026-10-10T11:00:00Z",
  modified: "2026-10-10T11:00:00Z",
  lastMessageAt: "2026-10-10T11:55:00Z",
  pinned: false,
  archived: false,
  worktreeRemoved: false,
  branch: "settings-store",
  activeTab: "t1",
  tabs: [{ id: "t1", harness: "claude", model: "", permissionMode: "auto", status: "idle", created: "", modified: "" }],
  ...extra,
});
const context = {
  link: { name: "web", branch: "settings-store" },
  harnesses: [{ id: "claude", name: "Claude" }],
  now: NOW,
};

describe("sessionCardFacts", () => {
  it("lists project, where it runs, branch, agent and status with its last activity", () => {
    const facts = sessionCardFacts(session(), { ...context, status: "Needs approval", unread: false });
    expect(facts.map((fact) => [fact.key, fact.value])).toEqual([
      ["project", "web"],
      ["runs", ThisComputer],
      ["branch", "settings-store"],
      ["agent", "Claude"],
      ["status", "Needs approval · 5m ago"],
    ]);
  });

  it("names the model after the agent and says unread in the status", () => {
    const facts = sessionCardFacts(
      session({ tabs: [{ id: "t1", harness: "claude", model: "claude-opus-5-5", permissionMode: "auto", status: "completed", created: "", modified: "" }] }),
      { ...context, status: "Done", unread: true },
    );
    expect(facts.find((fact) => fact.key === "agent")?.value).toMatch(/^Claude · .+/);
    expect(facts.find((fact) => fact.key === "status")?.value).toBe("Done · Unread · 5m ago");
  });

  it("omits a line whose data is missing and never makes one up", () => {
    const facts = sessionCardFacts(
      session({ id: "cloud:org/ws/s1", branch: undefined, tabs: [], lastMessageAt: undefined, created: "" }),
      { ...context, link: null, harnesses: [], status: "", unread: false },
    );
    expect(facts).toEqual([]);
  });

  it("falls back to the agent's id when its name is not known", () => {
    const facts = sessionCardFacts(session(), { ...context, harnesses: [], status: "Idle", unread: false });
    expect(facts.find((fact) => fact.key === "agent")?.value).toBe("claude");
  });
});

describe("cloudSessionCardFacts", () => {
  const cloudRow = (extra: Partial<CloudSessionRow> = {}): CloudSessionRow => ({
    key: "cloud:org:ws:s1", orgId: "org", workspaceId: "ws", sessionId: "s1", title: "Review fix", branch: "fix-login", worktreeName: null,
    created: "2026-10-10T11:00:00Z", modified: "2026-10-10T11:00:00Z", lastMessageAt: "2026-10-10T11:55:00Z", pinned: false, archived: false,
    tabs: [
      { tabId: "a", harness: "codex", title: null, status: "idle", unread: false, pendingApprovals: 0, live: false },
      { tabId: "b", harness: "claude", title: null, status: "completed", unread: true, pendingApprovals: 0, live: false },
    ],
    source: "live",
    ...extra,
  });

  it("lists the cloud workspace it runs in, its branch, the agent in front and its status, from the row's own data", () => {
    const facts = cloudSessionCardFacts(cloudRow(), { workspace: "One", harnesses: [{ id: "claude", name: "Claude" }], frontTabId: "b", status: "Done", unread: true, now: NOW });
    expect(facts.map((fact) => [fact.key, fact.value])).toEqual([
      ["runs", "Cloud workspace One"],
      ["branch", "fix-login"],
      ["agent", "Claude"],
      ["status", "Done · Unread · 5m ago"],
    ]);
  });

  it("takes the branch from the row's status when the row names none, and omits what it does not know", () => {
    expect(cloudSessionCardFacts(cloudRow({ branch: null, rowStatus: { tabs: [], branch: "fix" } as CloudSessionRow["rowStatus"] }), { workspace: "One", harnesses: [], frontTabId: null, status: "", unread: false, now: NOW })
      .map((fact) => [fact.key, fact.value])).toEqual([["runs", "Cloud workspace One"], ["branch", "fix"], ["agent", "codex"], ["status", "5m ago"]]);
    expect(cloudSessionCardFacts(cloudRow({ branch: null, tabs: [], lastMessageAt: null, created: "" }), { workspace: "", harnesses: [], frontTabId: null, status: "", unread: false, now: NOW })).toEqual([]);
  });
});

describe("SessionCardBody", () => {
  it("shows the full title wrapped, each fact, any notes, and the footer hint", () => {
    render(<SessionCardBody title={session().title} facts={[{ key: "project", label: "Project", value: "web" }]} notes={["Workspace removed · resumes in /repos/web"]} />);
    const title = screen.getByText(session().title);
    expect(title.className).toContain("break-words");
    expect(title.className).not.toContain("truncate");
    expect(screen.getByText("Project")).toBeTruthy();
    expect(screen.getByText("web")).toBeTruthy();
    expect(screen.getByText("Workspace removed · resumes in /repos/web")).toBeTruthy();
    expect(screen.getByText("Click to open · ⋮ for more actions")).toBeTruthy();
  });
});

describe("SessionHoverCard", () => {
  it("opens beside the row, opaque, after a hover delay, and reads its facts", async () => {
    vi.useFakeTimers();
    try {
      render(
        <TooltipProvider>
          <div data-testid="sidebar-rail">
            <div>
              <SessionHoverCard title="Fix login" facts={() => [{ key: "branch", label: "Branch", value: "fix-login" }]}>
                <button type="button">Fix login</button>
              </SessionHoverCard>
            </div>
          </div>
        </TooltipProvider>,
      );
      const trigger = screen.getByRole("button", { name: "Fix login" });
      fireEvent.pointerMove(trigger);
      act(() => void vi.advanceTimersByTime(200));
      expect(document.querySelector("[data-testid='session-hover']")).toBeNull();
      act(() => void vi.advanceTimersByTime(400));
      const card = document.querySelector<HTMLElement>("[data-testid='session-hover']")!;
      expect(card).toBeTruthy();
      expect(card.getAttribute("data-side")).toBe("right");
      expect(within(card).getByText("fix-login")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
  it("reads its facts only when the card opens, never on a row's render", async () => {
    vi.useFakeTimers();
    try {
      const facts = vi.fn(() => [{ key: "branch" as const, label: "Branch", value: "fix-login" }]);
      const row = () => (
        <TooltipProvider>
          <SessionHoverCard title="Fix login" facts={facts}>
            <button type="button">Fix login</button>
          </SessionHoverCard>
        </TooltipProvider>
      );
      const view = render(row());
      view.rerender(row());
      expect(facts).not.toHaveBeenCalled();
      fireEvent.pointerMove(screen.getByRole("button", { name: "Fix login" }));
      act(() => void vi.advanceTimersByTime(600));
      expect(document.querySelector("[data-testid='session-hover']")).toBeTruthy();
      expect(facts).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it("lets go when the pointer moves on to the row's Archive button, whose own tip then shows", () => {
    vi.useFakeTimers();
    try {
      render(
        <TooltipProvider>
          <SessionHoverCard title="Fix login" facts={() => []}><button type="button">Fix login</button></SessionHoverCard>
          <WithTooltip label="Archive"><button type="button" aria-label="Archive Fix login" /></WithTooltip>
        </TooltipProvider>,
      );
      const row = screen.getByRole("button", { name: "Fix login" });
      const archive = screen.getByRole("button", { name: "Archive Fix login" });
      fireEvent.pointerMove(row);
      act(() => void vi.advanceTimersByTime(600));
      expect(document.querySelector("[data-testid='session-hover']")).toBeTruthy();
      fireEvent.pointerLeave(row, { relatedTarget: archive });
      fireEvent.pointerMove(archive);
      act(() => void vi.advanceTimersByTime(600));
      expect(document.querySelector("[data-testid='session-hover']")).toBeNull();
      expect(screen.getByRole("tooltip").textContent).toContain("Archive");
    } finally {
      vi.useRealTimers();
    }
  });
});
