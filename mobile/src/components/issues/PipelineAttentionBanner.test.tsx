// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const openExternal = vi.hoisted(() => vi.fn());

vi.mock("@mobile/ui/theme", () => ({
  useTheme: () => ({
    palette: {
      card: "#141414",
      border: "#2a2a2a",
      ink: "#f5f5f5",
      muted: "#a0a0a0",
      warning: "#e0a030",
      danger: "#e05252",
      success: "#3fb950",
    },
  }),
}));

vi.mock("./issue-format", () => ({
  openSafeExternalUrlWithConfirmation: openExternal,
}));

vi.mock("lucide-react-native", () => ({
  CircleAlert: () => <span data-icon="alert" />,
  ExternalLink: () => <span data-icon="external" />,
  GitMerge: () => <span data-icon="merge" />,
  X: () => <span data-icon="close" />,
}));

vi.mock("react-native", () => {
  const Box = ({ children, testID, accessibilityLabel }: { children?: ReactNode; testID?: string; accessibilityLabel?: string }) => (
    <div data-testid={testID} aria-label={accessibilityLabel}>{children}</div>
  );
  return {
    Platform: { OS: "ios" },
    View: Box,
    Text: Box,
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, testID, accessibilityLabel }: any) => (
      <button data-testid={testID} aria-label={accessibilityLabel} onClick={onPress}>
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
  };
});

import {
  PipelineAttentionBanner,
  resetDismissedMobilePipelineAttention,
  selectMobileAttentionPipeline,
} from "./PipelineAttentionBanner";

describe("mobile PipelineAttentionBanner", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetDismissedMobilePipelineAttention();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    openExternal.mockReset();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("shows the Needs you reason, opens the PR link, and triggers Details", async () => {
    const onOpenDetails = vi.fn();
    await act(async () => {
      root.render(
        <PipelineAttentionBanner
          pipeline={{
            state: "needsYou",
            stage: "merge",
            reason: { kind: "checksStalled" },
            note: "Checks have not finished after 60 minutes: cursor (check_suites #1), xcode-cloud (check_suites #2).",
            pr: { number: 2129, url: "https://github.com/acme/repo/pull/2129" },
          }}
          onOpenDetails={onOpenDetails}
        />,
      );
    });

    const banner = container.querySelector('[data-testid="pipeline-attention-banner"]');
    expect(banner?.textContent).toContain("Needs you");
    expect(banner?.textContent).toContain("PR #2129");
    expect(banner?.textContent).toContain(
      "Checks have not finished after 60 minutes: cursor (check_suites #1), xcode-cloud (check_suites #2).",
    );

    const prBtn = container.querySelector('[data-testid="pipeline-attention-pr"]') as HTMLButtonElement;
    await act(async () => prBtn.click());
    expect(openExternal).toHaveBeenCalledWith("https://github.com/acme/repo/pull/2129");

    const detailsBtn = container.querySelector('[data-testid="pipeline-attention-details"]') as HTMLButtonElement;
    await act(async () => detailsBtn.click());
    expect(onOpenDetails).toHaveBeenCalledTimes(1);
  });

  it("renders nothing when the pipeline does not need attention", async () => {
    await act(async () => {
      root.render(
        <PipelineAttentionBanner
          pipeline={{
            state: "working",
            stage: "review",
            note: "Review 1 of 3 running.",
          }}
        />,
      );
    });
    expect(container.querySelector('[data-testid="pipeline-attention-banner"]')).toBeNull();
  });

  it("prefers live summary.pipeline over a stale fetched pipeline snapshot", () => {
    const staleWorking = { state: "working", stage: "review", note: "Review 1 of 3 running." };
    const staleNeedsYou = { state: "needsYou", stage: "merge", note: "Checks stalled." };
    const liveNeedsYou = { state: "needsYou", stage: "merge", reason: { kind: "checksStalled" }, note: "Checks have not finished after 60 minutes." };
    const liveMerged = { state: "merged", stage: "merge", note: "Merged." };

    // Live summary transition to needsYou is not shadowed by an older fetched working snapshot.
    expect(selectMobileAttentionPipeline(liveNeedsYou, staleWorking)).toBe(liveNeedsYou);
    // Live summary resolution/merge or null clears a stale fetched needsYou snapshot.
    expect(selectMobileAttentionPipeline(liveMerged, staleNeedsYou)).toBe(liveMerged);
    expect(selectMobileAttentionPipeline(null, staleNeedsYou)).toBeNull();
    // Older host without summary.pipeline falls back to the fetched snapshot.
    expect(selectMobileAttentionPipeline(undefined, staleNeedsYou)).toBe(staleNeedsYou);
    expect(selectMobileAttentionPipeline(undefined, null)).toBeNull();
  });

  it("hides pre-merge author stops while authorWorking is true and keeps merge stops visible", async () => {
    await act(async () => {
      root.render(
        <PipelineAttentionBanner
          pipeline={{
            state: "needsYou",
            stage: "pullRequest",
            reason: { kind: "uncommittedChanges" },
            note: "The workspace has uncommitted changes in 1 file: factory-test-prompt.md. Commit or discard them.",
          }}
          authorWorking
        />,
      );
    });
    expect(container.querySelector('[data-testid="pipeline-attention-banner"]')).toBeNull();

    await act(async () => {
      root.render(
        <PipelineAttentionBanner
          pipeline={{
            state: "needsYou",
            stage: "merge",
            reason: { kind: "checksStalled" },
            note: "Checks have not finished after 60 minutes: ci.",
          }}
          authorWorking
        />,
      );
    });
    expect(container.querySelector('[data-testid="pipeline-attention-banner"]')?.textContent).toContain(
      "Checks have not finished",
    );
  });

  it("hides the notification when the close button is pressed and re-shows on a new state", async () => {
    const dirty = {
      state: "needsYou",
      stage: "pullRequest",
      reason: { kind: "uncommittedChanges" },
      note: "The workspace has uncommitted changes in 1 file: factory-test-prompt.md. Commit or discard them.",
    };
    await act(async () => {
      root.render(<PipelineAttentionBanner pipeline={dirty} scopeKey="pipe-1" />);
    });
    expect(container.querySelector('[data-testid="pipeline-attention-banner"]')).not.toBeNull();

    const closeBtn = container.querySelector('[data-testid="pipeline-attention-dismiss"]') as HTMLButtonElement;
    await act(async () => closeBtn.click());
    expect(container.querySelector('[data-testid="pipeline-attention-banner"]')).toBeNull();

    // Same notice stays hidden on re-render, while a new state re-appears.
    await act(async () => {
      root.render(<PipelineAttentionBanner pipeline={{ ...dirty }} scopeKey="pipe-1" />);
    });
    expect(container.querySelector('[data-testid="pipeline-attention-banner"]')).toBeNull();

    await act(async () => {
      root.render(
        <PipelineAttentionBanner
          pipeline={{ state: "readyToMerge", stage: "merge", note: "Reviewed and checks passed. Ready to merge." }}
          scopeKey="pipe-1"
        />,
      );
    });
    expect(container.querySelector('[data-testid="pipeline-attention-banner"]')?.textContent).toContain("Ready to merge");
  });
});
