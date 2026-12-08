import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FirstMessagePreview } from "@/lib/agentEvents";
import type { WorkspaceSetup } from "@/lib/workspaceSetup";
import type { SessionEntry } from "@/types/session";

vi.mock("@/icons", () => new Proxy({}, {
  has: () => true,
  get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />),
}));
vi.mock("@/components/ui/tooltip", () => ({
  TooltipProvider: ({ children }: { children: import("react").ReactNode }) => children,
  WithTooltip: ({ children }: { children: import("react").ReactNode }) => children,
  Kbd: () => null,
  KbdGroup: () => null,
}));
vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `asset://localhost/${encodeURIComponent(path)}`,
  invoke: vi.fn(),
}));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/browser", () => ({ openBrowserTab: vi.fn() }));

import { FirstMessage } from "./FirstMessage";

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

const baseSession: SessionEntry = {
  id: "s-1",
  kind: "project",
  projectPath: "/repos/demo",
  cwd: "/repos/demo/.worktrees/feature",
  worktreeName: "feature",
  branch: "raccoon/feature",
  baseRef: "main",
  worktreeBase: {
    commit: "abc123",
    from: "main",
    fetched: false,
    warning: null,
    fileCopy: {
      copiedCount: 1,
      firstCopied: ".env.local",
      copiedBytes: 32,
      skippedCount: 0,
      skipped: [],
      warnings: [],
      error: null,
    },
  },
  worktreeRemoved: false,
  title: "Test session",
  created: "2026-12-06T00:00:00Z",
  modified: "2026-12-06T00:00:00Z",
  archived: false,
  pinned: false,
  activeTab: "t-1",
  tabs: [],
};

const runningSetup: WorkspaceSetup = {
  sessionId: "s-1",
  paneId: "setup",
  command: "pnpm install",
  status: "running",
  exitCode: null,
  error: null,
  hasPane: true,
};

const baseMessage: FirstMessagePreview = {
  requestId: "req-1",
  text: "Check the failing unit tests",
  images: [],
  files: [],
  startedAt: Date.now() - 5000,
  error: null,
};

describe("FirstMessage", () => {
  it("shows the sent prompt and shimmering Working status with immediate timer counter, and never shows Sending", () => {
    vi.useFakeTimers();
    const now = new Date("2026-12-08T15:00:00Z").getTime();
    vi.setSystemTime(now);

    render(
      <FirstMessage
        message={{ ...baseMessage, startedAt: now }}
        session={baseSession}
        agent="Claude Code"
        setup={runningSetup}
      />,
    );

    const root = screen.getByTestId("first-message");
    expect(root.textContent).toContain("Check the failing unit tests");
    expect(root.textContent).not.toContain("Sending");

    const working = screen.getByTestId("working-line");
    expect(working.getAttribute("role")).toBe("status");
    expect(working.textContent).toBe("Working 0s");
    expect(working.querySelector(".text-shimmer")?.textContent).toBe("Working");
    expect(root.querySelectorAll("svg.animate-spin")).toHaveLength(0);

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(working.textContent).toBe("Working 3s");

    expect(root.textContent).not.toContain("Starting the session");
    expect(root.textContent).not.toContain("Starting Claude Code");
    expect(root.textContent).not.toContain("Your first message is held");
    expect(root.textContent).not.toContain("Created worktree");
    expect(root.textContent).not.toContain("Running the setup script");
    expect(root.textContent).not.toContain("Setup tab");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows the alert error without Working when sending the first message fails", () => {
    render(
      <FirstMessage
        message={{ ...baseMessage, error: "Agent could not start" }}
        session={baseSession}
        agent="Claude Code"
        setup={runningSetup}
      />,
    );

    const root = screen.getByTestId("first-message");
    expect(root.textContent).toContain("Check the failing unit tests");
    expect(screen.queryByTestId("working-line")).toBeNull();
    expect(root.textContent).not.toContain("Sending…");

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("Couldn't send the first message: Agent could not start");
  });
});
