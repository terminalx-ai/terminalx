// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const alertMock = vi.hoisted(() => vi.fn());
const openUrlMock = vi.hoisted(() => vi.fn(async () => undefined));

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

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock("lucide-react-native", () => ({
  Check: () => <span data-icon="check" />,
  Ellipsis: () => <span data-icon="ellipsis" />,
  ExternalLink: () => <span data-icon="external" />,
  X: () => <span data-icon="x" />,
}));

vi.mock("react-native", () => {
  const Box = ({ children, testID, accessibilityLabel }: { children?: ReactNode; testID?: string; accessibilityLabel?: string }) => (
    <div data-testid={testID} aria-label={accessibilityLabel}>{children}</div>
  );
  return {
    Platform: { OS: "ios" },
    Alert: { alert: alertMock },
    Linking: { openURL: openUrlMock },
    View: Box,
    Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => <span data-testid={testID}>{children}</span>,
    ScrollView: Box,
    ActivityIndicator: () => <span data-testid="spinner" />,
    AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove: () => undefined }) },
    Modal: ({ children, visible }: { children?: ReactNode; visible: boolean }) => (visible ? <div data-testid="modal">{children}</div> : null),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, testID, accessibilityLabel, disabled }: any) => (
      <button data-testid={testID} aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
  };
});

import { BotFixesView } from "./BotFixesView";
import type { BotFix } from "@mobile/data/bot-fixes";

describe("BotFixesView", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    alertMock.mockReset();
    openUrlMock.mockReset();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("renders a single Needs you fix with Dismiss and Open pull request, Suggested rows with plain StateWord labels, and Applied count", async () => {
    const onDismiss = vi.fn(async () => ({ ok: true as const }));
    const fixes: BotFix[] = [
      {
        id: "fix-1",
        botName: "Atlas",
        title: "Guard null session token on refresh",
        summary: "Prevents crash when resuming after backgrounding.",
        state: "needsYou",
        prUrl: "https://github.com/acme/app/pull/412",
        prNumber: 412,
        updatedAt: "2026-12-30T11:55:00Z",
      },
      {
        id: "fix-2",
        botName: "Atlas",
        title: "Avoid duplicate retry timer",
        summary: "Clears previous reconnect handle.",
        state: "inReview",
        prUrl: "https://github.com/acme/app/pull/413",
        prNumber: 413,
        updatedAt: "2026-12-30T11:50:00Z",
      },
      {
        id: "fix-3",
        botName: "Iris",
        title: "Trim stale draft cache",
        summary: "Drops entries older than 7 days.",
        state: "readyToReview",
        prUrl: "https://github.com/acme/app/pull/414",
        prNumber: 414,
        updatedAt: "2026-12-30T11:45:00Z",
      },
    ];

    await act(async () => {
      root.render(
        <BotFixesView
          fixes={fixes}
          appliedCount={4}
          now={Date.parse("2026-12-30T12:00:00Z")}
          canDrive
          connected
          onDismiss={onDismiss}
        />,
      );
    });

    const text = container.textContent ?? "";
    expect(text).toContain("Needs you");
    expect(text).toContain("Guard null session token on refresh");
    expect(text).toContain("Dismiss");
    expect(text).toContain("Open pull request");
    expect(text).toContain("Suggested");
    expect(text).toContain("In review");
    expect(text).toContain("Ready to review");
    expect(text).toContain("Applied");
    expect(text).toContain("4");

    // Needs you comes before Suggested, which comes before Applied.
    expect(text.indexOf("Needs you")).toBeLessThan(text.indexOf("Suggested"));
    expect(text.indexOf("Suggested")).toBeLessThan(text.indexOf("Applied"));

    // Pressing Open pull request prompts safely and opens the PR URL on confirm.
    const openPrBtn = container.querySelector('[data-testid="bot-fix-open-pr-fix-1"]') as HTMLButtonElement;
    await act(async () => openPrBtn.click());
    expect(alertMock).toHaveBeenCalledTimes(1);
    const [, href, actions] = alertMock.mock.calls[0]!;
    expect(href).toBe("https://github.com/acme/app/pull/412");
    await act(async () => actions.find((a: { text: string }) => a.text === "Open").onPress());
    expect(openUrlMock).toHaveBeenCalledWith("https://github.com/acme/app/pull/412");

    // Pressing Dismiss triggers onDismiss with the fix.
    const dismissBtn = container.querySelector('[data-testid="bot-fix-dismiss-fix-1"]') as HTMLButtonElement;
    await act(async () => dismissBtn.click());
    expect(onDismiss).toHaveBeenCalledWith(expect.objectContaining({ id: "fix-1" }));
  });

  it("hides Applied when count is zero and shows a calm empty state when there are no fixes", async () => {
    await act(async () => {
      root.render(<BotFixesView fixes={[]} appliedCount={0} canDrive connected />);
    });
    const text = container.textContent ?? "";
    expect(text).not.toContain("Applied");
    expect(text).toContain("No fixes yet");
  });

  it("tucks row Dismiss behind the ellipsis menu on Suggested rows", async () => {
    const onDismiss = vi.fn(async () => ({ ok: true as const }));
    await act(async () => {
      root.render(
        <BotFixesView
          fixes={[
            {
              id: "fix-2",
              title: "Avoid duplicate retry timer",
              state: "readyToReview",
              prUrl: "https://github.com/acme/app/pull/413",
            },
          ]}
          canDrive
          connected
          onDismiss={onDismiss}
        />,
      );
    });

    const moreBtn = container.querySelector('[data-testid="bot-fix-row-menu-fix-2"]') as HTMLButtonElement;
    expect(moreBtn).toBeTruthy();
    await act(async () => moreBtn.click());

    const menuDismiss = container.querySelector('[data-testid="bot-fix-menu-dismiss"]') as HTMLButtonElement;
    expect(menuDismiss?.textContent).toContain("Dismiss");
    await act(async () => menuDismiss.click());
    expect(onDismiss).toHaveBeenCalledWith(expect.objectContaining({ id: "fix-2" }));
  });
});
