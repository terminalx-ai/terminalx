import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IssuePipeline } from "@/types/issuePipeline";

const mocks = vi.hoisted(() => ({
  actOnAnyPipeline: vi.fn(async () => {}),
  openExternalWebUrl: vi.fn(async () => {}),
  showPanelTab: vi.fn(),
}));

vi.mock("@/lib/issuePipeline", async (original) => ({
  ...(await original<typeof import("@/lib/issuePipeline")>()),
  actOnAnyPipeline: mocks.actOnAnyPipeline,
}));

vi.mock("@/lib/externalUrl", () => ({
  openExternalWebUrl: mocks.openExternalWebUrl,
}));

vi.mock("@/lib/panelRequests", () => ({
  showPanelTab: mocks.showPanelTab,
}));

import { PipelineAttentionBanner } from "./PipelineAttentionBanner";

function pipeline(patch: Partial<IssuePipeline> = {}): IssuePipeline {
  return {
    id: "pipe-1",
    projectPath: "/repo",
    branch: "raccoon/fix",
    author: { sessionId: "sess-1", tabId: "tab-1" },
    autoMerge: false,
    resolveConflicts: true,
    stopped: false,
    stage: "merge",
    state: "needsYou",
    round: 1,
    maxRounds: 3,
    securityAreas: [],
    events: [],
    created: "2026-12-25T12:48:10Z",
    modified: "2026-12-25T14:14:07Z",
    pr: { number: 2129, url: "https://github.com/acme/repo/pull/2129", base: "main" },
    ...patch,
  };
}

describe("PipelineAttentionBanner", () => {
  beforeEach(() => {
    mocks.actOnAnyPipeline.mockReset().mockResolvedValue(undefined);
    mocks.openExternalWebUrl.mockReset().mockResolvedValue(undefined);
    mocks.showPanelTab.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it("shows the stalled-checks reason, PR link, and actions when a pipeline needs attention", async () => {
    const stalled = pipeline({
      reason: {
        kind: "checksStalled",
        minutes: 60,
        names: ["cursor (check_suites #1)", "xcode-cloud (check_suites #2)"],
      },
      note: "Checks have not finished after 60 minutes: cursor (check_suites #1), xcode-cloud (check_suites #2).",
    });

    render(<PipelineAttentionBanner pipeline={stalled} />);

    const banner = screen.getByTestId("pipeline-attention-banner");
    expect(banner.textContent).toContain("Needs you");
    expect(banner.textContent).toContain("PR #2129");
    expect(banner.textContent).toContain(
      "Checks have not finished after 60 minutes: cursor (check_suites #1), xcode-cloud (check_suites #2).",
    );

    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(mocks.actOnAnyPipeline).toHaveBeenCalledWith(stalled, "advance"));

    fireEvent.click(screen.getByRole("button", { name: "Show progress" }));
    expect(mocks.showPanelTab).toHaveBeenCalledWith("branch");

    fireEvent.click(screen.getByRole("button", { name: /PR #2129/ }));
    expect(mocks.openExternalWebUrl).toHaveBeenCalledWith("https://github.com/acme/repo/pull/2129");
  });

  it("shows Merge when the pipeline is ready to merge and hides when no attention is needed", () => {
    const ready = pipeline({
      state: "readyToMerge",
      note: "Reviewed and checks passed. Ready to merge.",
    });
    const { rerender } = render(<PipelineAttentionBanner pipeline={ready} />);
    expect(screen.getByTestId("pipeline-attention-banner").textContent).toContain("Ready to merge");
    expect(screen.getByRole("button", { name: "Merge" })).toBeTruthy();

    rerender(<PipelineAttentionBanner pipeline={pipeline({ state: "working", note: "Opening PR." })} />);
    expect(screen.queryByTestId("pipeline-attention-banner")).toBeNull();

    rerender(<PipelineAttentionBanner pipeline={pipeline({ reason: { kind: "pullRequestClosed" }, note: "Closed." })} />);
    expect(screen.queryByTestId("pipeline-attention-banner")).toBeNull();
  });
});
