import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BranchTab } from "./BranchTab";

vi.mock("./BranchPanel", () => ({
  BranchPanel: ({ top, children }: { top?: React.ReactNode; children?: React.ReactNode }) => (
    <div data-testid="mock-branch-panel">
      {top}
      {children}
    </div>
  ),
}));

vi.mock("./PrPanel", () => ({
  PrPanel: ({ held, inline }: { held?: boolean; inline?: boolean }) => (
    <div data-testid="mock-pr-panel" data-held={String(Boolean(held))} data-inline={String(Boolean(inline))} />
  ),
}));

vi.mock("./BranchAutopilot", () => ({
  BranchAutopilot: ({ offer }: { offer: boolean }) => (
    <div data-testid="mock-autopilot" data-offer={String(offer)} />
  ),
}));

vi.mock("@/lib/projectForge", () => ({
  useProjectForge: () => "github",
}));

vi.mock("@/lib/sessions", () => ({
  useSessionSelector: () => "/repos/terminalx",
}));

afterEach(cleanup);

describe("BranchTab", () => {
  it("renders BranchPanel + PrPanel + offered Autopilot for local branches", () => {
    render(
      <BranchTab
        branch={{ cwd: "/repos/terminalx", active: true, version: 1, sessionId: "s1" }}
        pr={{ cwd: "/repos/terminalx", branch: "feat/test", active: true, busy: false, sessionId: "s1" }}
      />,
    );

    expect(screen.getByTestId("branch-tab")).toBeTruthy();
    expect(screen.getByTestId("mock-branch-panel")).toBeTruthy();
    expect(screen.getByTestId("mock-pr-panel").getAttribute("data-held")).toBe("true");
    expect(screen.getByTestId("mock-autopilot").getAttribute("data-offer")).toBe("true");
  });

  it("renders PrPanel without BranchPanel and unheld when branch is null (cloud workspace)", () => {
    render(
      <BranchTab
        branch={null}
        pr={{ cwd: "/workspace", branch: "main", active: true, busy: false, sessionId: "s-cloud" }}
      />,
    );

    expect(screen.queryByTestId("mock-branch-panel")).toBeNull();
    expect(screen.getByTestId("mock-pr-panel").getAttribute("data-held")).toBe("false");
    expect(screen.getByTestId("mock-autopilot").getAttribute("data-offer")).toBe("false");
  });
});
