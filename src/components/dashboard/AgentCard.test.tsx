import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionEntry } from "@/types/session";
import type { DashboardState } from "@/lib/dashboard";
import type { AgentEvent } from "@/types/events";
import { replaceTabEvents } from "@/lib/agentEvents";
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

describe("an agent card", () => {
  it("says nothing twice: under Working it does not say Working, and nothing empty has a line", () => {
    const { container } = card("working");
    expect(container.querySelector("article")!.textContent).toBe("Fix login3moapi".replace("3mo", container.querySelector("article span.tabular-nums")!.textContent!));
    expect(container.textContent).not.toContain("—");
  });

  it("names the state where it says more than the column, with one mark for it", () => {
    const { container } = render(<AgentCard session={{ ...session, rowStatus: { tabs: [{ status: "in_progress", activity: "setting_up" }] } }} column="working" agentName="Claude Code" focused={false} onFocus={() => {}} />);
    expect(container.textContent).toContain("Setting up");
    expect(container.querySelectorAll(".tx-breathe")).toHaveLength(1);
  });

  it("says the question its agent asks in the terminal", () => {
    replaceTabEvents("s1", "t1", [{ id: "e1", seq: 1, sessionId: "s1", tabId: "t1", ts: "2026-10-01T00:00:00.000Z", harness: "claude", payload: { type: "terminal_prompt", prompt: { id: "p", title: "Trust this repository?", text: "", options: [{ label: "No, exit" }, { label: "Yes" }] } } } as unknown as AgentEvent]);
    const { container } = render(<AgentCard answers session={{ ...session, tabs: [{ ...session.tabs[0]!, status: "waiting" }], rowStatus: { tabs: [{ status: "waiting" }] } }} column="needs" agentName="Claude Code" focused={false} onFocus={() => {}} />);
    expect(container.textContent).toContain("Trust this repository?");
  });

  it("never cuts a command that can be allowed on the card, and cuts one that has to be opened", () => {
    const waiting = { ...session, tabs: [{ ...session.tabs[0]!, status: "waiting" as const }] };
    const shown = (command: string) => {
      const options = [{ id: "yes", label: "Allow", kind: "allow_once" }, { id: "no", label: "Deny", kind: "deny" }];
      replaceTabEvents("s1", "t1", [{ id: "e1", seq: 1, sessionId: "s1", tabId: "t1", ts: "2026-10-01T00:00:00.000Z", harness: "claude", payload: { type: "permission_requested", requestId: "r", toolUseId: "u", toolName: "Bash", input: { command }, options } } as unknown as AgentEvent]);
      const { container, unmount } = render(<AgentCard answers session={waiting} column="needs" agentName="Claude Code" focused={false} onFocus={() => {}} />);
      const code = container.querySelector("code")!;
      expect(code.textContent).toBe(command);
      const result = { cut: !!code.closest("[class*='line-clamp'], .truncate"), buttons: [...container.querySelectorAll("[role=group] button")].map((button) => button.textContent) };
      unmount();
      return result;
    };
    expect(shown(`pnpm build && ${"x".repeat(180)} && git push --force`)).toEqual({ cut: false, buttons: ["Deny", "Allow"] });
    expect(shown(`echo ${"x".repeat(300)}`)).toEqual({ cut: true, buttons: [] });
  });

  it("keeps still what does not work", () => {
    for (const column of ["needs", "done", "not-started"] as const) {
      const status = column === "needs" ? "waiting" : column === "done" ? "completed" : "idle";
      const { container, unmount } = render(<AgentCard session={{ ...session, tabs: [{ ...session.tabs[0]!, status }] }} column={column} agentName="Claude Code" focused={false} onFocus={() => {}} />);
      expect(container.querySelector(".tx-breathe, [class*='animate-']"), column).toBeNull();
      unmount();
    }
  });

  it("names a branch only where the session has one of its own", () => {
    const own = render(<AgentCard session={{ ...session, cwd: "/repos/api/.raccoon/worktrees/fix-login", worktreeName: "fix-login" }} column="working" agentName="Claude Code" focused={false} onFocus={() => {}} />);
    expect(own.container.textContent).toContain("fix-login");
    own.unmount();
    expect(render(<AgentCard session={{ ...session, branch: "main" }} column="working" agentName="Claude Code" focused={false} onFocus={() => {}} />).container.textContent).not.toContain("main");
  });
});
