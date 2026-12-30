// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@mobile/ui/theme", () => ({
  useTheme: () => ({
    palette: {
      page: "#000000",
      card: "#000000",
      raised: "#1a1a1a",
      selected: "#2a2a2a",
      ink: "#ffffff",
      muted: "#ababab",
      faint: "#8c8c8c",
      accent: "#ffffff",
      accentInk: "#000000",
      success: "#62d991",
      warning: "#f2b95a",
      info: "#7db0ff",
      danger: "#ff7a7a",
      link: "#7db0ff",
      border: "#ffffff26",
    },
  }),
}));

vi.mock("react-native", () => {
  const Box = ({ children, testID, accessibilityLabel }: { children?: ReactNode; testID?: string; accessibilityLabel?: string }) => (
    <div data-testid={testID} aria-label={accessibilityLabel}>{children}</div>
  );
  return {
    Platform: { OS: "ios" },
    View: Box,
    Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => <span data-testid={testID}>{children}</span>,
    ActivityIndicator: () => <span data-testid="spinner" />,
    AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove: () => undefined }) },
    TextInput: ({ testID, value, onChangeText, placeholder, accessibilityLabel }: any) => (
      <input
        data-testid={testID}
        aria-label={accessibilityLabel}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChangeText(e.currentTarget.value)}
      />
    ),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, testID, accessibilityLabel, disabled }: any) => (
      <button data-testid={testID} aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
  };
});

import { FeaturePlanApprovalCard } from "./FeaturePlanApprovalCard";
import type { FeaturePlanApproval } from "@mobile/data/plan-approval";

const SAMPLE_PLAN: FeaturePlanApproval = {
  id: "pipe-42",
  title: "Add webhook signing",
  note: "Approve these steps before edits begin.",
  issueIdentifier: "PRO-710",
  pipelineId: "pipe-42",
  steps: [
    { number: 1, title: "Verify HMAC signature header", detail: "Reject invalid digests with 401." },
    { number: 2, title: "Enforce replay timestamp window" },
    { number: 3, title: "Add unit and integration tests" },
  ],
};

describe("FeaturePlanApprovalCard", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("renders a NeedsYou hairline card with Plan needs you, numbered steps, Ask for changes (filled), and Approve plan (solid)", async () => {
    const onApprovePlan = vi.fn(async () => ({ ok: true as const }));
    const onAskForChanges = vi.fn(async () => ({ ok: true as const }));

    await act(async () => {
      root.render(
        <FeaturePlanApprovalCard
          plan={SAMPLE_PLAN}
          canDrive
          onApprovePlan={onApprovePlan}
          onAskForChanges={onAskForChanges}
        />,
      );
    });

    const card = container.querySelector('[data-testid="feature-plan-approval-card"]');
    expect(card).toBeTruthy();
    const text = card?.textContent ?? "";
    expect(text).toContain("Plan needs you");
    expect(text).toContain("Add webhook signing");
    expect(text).toContain("1");
    expect(text).toContain("Verify HMAC signature header");
    expect(text).toContain("2");
    expect(text).toContain("Enforce replay timestamp window");
    expect(text).toContain("3");
    expect(text).toContain("Add unit and integration tests");

    // Quiet filled button comes before solid primary button.
    const askBtn = container.querySelector('[data-testid="plan-ask-for-changes-btn"]') as HTMLButtonElement;
    const approveBtn = container.querySelector('[data-testid="plan-approve-btn"]') as HTMLButtonElement;
    expect(askBtn?.textContent).toBe("Ask for changes");
    expect(approveBtn?.textContent).toBe("Approve plan");
    expect(text.indexOf("Ask for changes")).toBeLessThan(text.indexOf("Approve plan"));

    // Approve plan invokes callback.
    await act(async () => approveBtn.click());
    expect(onApprovePlan).toHaveBeenCalledTimes(1);

    // Ask for changes opens inline composer and submits feedback.
    await act(async () => askBtn.click());
    const input = container.querySelector('[data-testid="plan-changes-input"]') as HTMLInputElement;
    expect(input).toBeTruthy();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Skip step 2 for now");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const sendBtn = container.querySelector('[data-testid="plan-changes-send-btn"]') as HTMLButtonElement;
    await act(async () => sendBtn.click());
    expect(onAskForChanges).toHaveBeenCalledWith("Skip step 2 for now");
  });

  it("hides mutation buttons when view-only and surfaces errors when approval fails", async () => {
    const onApprovePlan = vi.fn(async () => ({ ok: false as const, message: "Plan already approved." }));

    await act(async () => {
      root.render(<FeaturePlanApprovalCard plan={SAMPLE_PLAN} canDrive={false} />);
    });
    expect(container.querySelector('[data-testid="plan-approve-btn"]')).toBeNull();
    expect(container.textContent).toContain("view-only");

    await act(async () => {
      root.render(<FeaturePlanApprovalCard plan={SAMPLE_PLAN} canDrive onApprovePlan={onApprovePlan} />);
    });
    const approveBtn = container.querySelector('[data-testid="plan-approve-btn"]') as HTMLButtonElement;
    await act(async () => approveBtn.click());
    expect(container.textContent).toContain("Plan already approved.");
  });
});
