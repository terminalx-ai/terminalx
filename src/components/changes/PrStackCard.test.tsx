import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { PrStack } from "@/lib/api";
import { PrStackCard } from "./PrStackCard";

function threePrStack(overrides: Partial<PrStack> = {}): PrStack {
  return {
    rootBase: "main",
    currentNumber: 779,
    openCount: 3,
    nextOpenNumber: 784,
    source: "github",
    items: [
      {
        number: 779,
        title: "Add auth token store",
        url: "https://github.com/acme/app/pull/779",
        state: "OPEN",
        isDraft: false,
        base: "main",
        head: "feat/auth-1",
        headSha: "1111111111111111111111111111111111111111",
        isCurrent: true,
        blockedBy: null,
        needsRebase: false,
        retargetedTo: null,
        position: 1,
      },
      {
        number: 784,
        title: "Wire auth middleware",
        url: "https://github.com/acme/app/pull/784",
        state: "OPEN",
        isDraft: false,
        base: "feat/auth-1",
        head: "feat/auth-2",
        headSha: "2222222222222222222222222222222222222222",
        isCurrent: false,
        blockedBy: 779,
        needsRebase: false,
        retargetedTo: null,
        position: 2,
      },
      {
        number: 785,
        title: "Add auth settings UI",
        url: "https://github.com/acme/app/pull/785",
        state: "OPEN",
        isDraft: false,
        base: "feat/auth-2",
        head: "feat/auth-3",
        headSha: "3333333333333333333333333333333333333333",
        isCurrent: false,
        blockedBy: 784,
        needsRebase: false,
        retargetedTo: null,
        position: 3,
      },
    ],
    ...overrides,
  };
}

describe("PrStackCard (PRO-257)", () => {
  it("lists a three-PR stack in bottom-to-top order with current highlighted and blocked states", () => {
    const onStackChanges = vi.fn();
    const onSyncStack = vi.fn();
    render(
      <PrStackCard
        stack={threePrStack()}
        onStackChanges={onStackChanges}
        onSyncStack={onSyncStack}
      />,
    );

    expect(screen.getByText("Stack · 3 PRs")).toBeTruthy();
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0].getAttribute("data-testid")).toBe("stack-pr-779");
    expect(items[0].getAttribute("data-current")).toBe("true");
    expect(items[1].getAttribute("data-testid")).toBe("stack-pr-784");
    expect(items[2].getAttribute("data-testid")).toBe("stack-pr-785");

    expect(screen.getByTestId("stack-blocked-784").textContent).toContain("Blocked by #779");
    expect(screen.getByTestId("stack-blocked-785").textContent).toContain("Blocked by #784");

    fireEvent.click(screen.getByRole("button", { name: "Stack changes" }));
    expect(onStackChanges).toHaveBeenCalledWith("main");

    fireEvent.click(screen.getByRole("button", { name: "Sync stack" }));
    expect(onSyncStack).toHaveBeenCalledTimes(1);
  });

  it("shows Needs rebase, Retargeted to main, and Session kept after the bottom PR merges", () => {
    const onOpenPr = vi.fn();
    const onArchiveAnyway = vi.fn();
    const stack = threePrStack({
      openCount: 2,
      items: [
        {
          ...threePrStack().items[0],
          state: "MERGED",
          isCurrent: true,
        },
        {
          ...threePrStack().items[1],
          base: "main",
          blockedBy: null,
          needsRebase: true,
          retargetedTo: "main",
        },
        {
          ...threePrStack().items[2],
          blockedBy: 784,
          needsRebase: true,
        },
      ],
    });

    render(
      <PrStackCard
        stack={stack}
        showSessionKept
        onOpenPr={onOpenPr}
        onArchiveAnyway={onArchiveAnyway}
      />,
    );

    expect(screen.getByText("Stack · 2 open")).toBeTruthy();
    expect(screen.getByTestId("stack-session-kept").textContent).toContain("Session kept: 2 PRs in the stack still build on this branch.");
    expect(screen.getByTestId("stack-needs-rebase-784").textContent).toContain("Needs rebase");
    expect(screen.getByText(/Retargeted to/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open #784" }));
    expect(onOpenPr).toHaveBeenCalledWith(expect.objectContaining({ number: 784 }));

    fireEvent.click(screen.getByRole("button", { name: "Archive anyway" }));
    expect(onArchiveAnyway).toHaveBeenCalledTimes(1);
  });

  it("renders Graphite badge and Open in Graphite button for Graphite stacks (PRO-259)", () => {
    const onOpenGraphite = vi.fn();
    render(
      <PrStackCard
        stack={threePrStack({ source: "graphite", stackUrl: "https://app.graphite.dev/github/pr/acme/app/779" })}
        onOpenGraphite={onOpenGraphite}
      />,
    );

    expect(screen.getByText("Graphite")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open in Graphite" }));
    expect(onOpenGraphite).toHaveBeenCalledTimes(1);
  });
});
