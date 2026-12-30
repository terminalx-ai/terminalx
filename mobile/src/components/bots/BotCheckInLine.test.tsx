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

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

vi.mock("lucide-react-native", () => ({
  Check: () => <span data-icon="check" />,
  Clock: () => <span data-icon="clock" />,
  Ellipsis: () => <span data-icon="ellipsis" />,
  Play: () => <span data-icon="play" />,
  X: () => <span data-icon="x" />,
}));

vi.mock("react-native", () => {
  const Box = ({ children, testID, accessibilityLabel }: { children?: ReactNode; testID?: string; accessibilityLabel?: string }) => (
    <div data-testid={testID} aria-label={accessibilityLabel}>{children}</div>
  );
  return {
    Platform: { OS: "ios" },
    View: Box,
    Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => <span data-testid={testID}>{children}</span>,
    ScrollView: Box,
    Modal: ({ children, visible }: { children?: ReactNode; visible: boolean }) => (visible ? <div data-testid="modal">{children}</div> : null),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, testID, accessibilityLabel, disabled }: any) => (
      <button data-testid={testID} aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
  };
});

import { BotCheckInLine } from "./BotCheckInLine";

const NOW = Date.parse("2026-12-30T12:00:00Z");

describe("BotCheckInLine", () => {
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

  it("renders a single quiet check-in line with Check now and Cancel tucked under the ellipsis menu and never says wake", async () => {
    const onCheckNow = vi.fn(async () => ({ ok: true as const }));
    const onCancel = vi.fn(async () => ({ ok: true as const }));

    await act(async () => {
      root.render(
        <BotCheckInLine
          checkIn={{
            id: "ci-1",
            nextAt: new Date(NOW + 3 * 60_000).toISOString(),
            remaining: 2,
          }}
          now={NOW}
          canDrive
          connected
          onCheckNow={onCheckNow}
          onCancel={onCancel}
        />,
      );
    });

    const line = container.querySelector('[data-testid="bot-checkin-line"]');
    expect(line).toBeTruthy();
    expect(line?.textContent).toContain("Checks again in 3 min · up to 2 more times");
    expect((container.textContent ?? "").toLowerCase()).not.toContain("wake");

    // Check now and Cancel are hidden under "…" until opened.
    expect(container.querySelector('[data-testid="bot-checkin-now"]')).toBeNull();
    expect(container.querySelector('[data-testid="bot-checkin-cancel"]')).toBeNull();

    const menuBtn = container.querySelector('[data-testid="bot-checkin-menu"]') as HTMLButtonElement;
    await act(async () => menuBtn.click());
    expect((container.textContent ?? "").toLowerCase()).not.toContain("wake");

    const checkNowBtn = container.querySelector('[data-testid="bot-checkin-now"]') as HTMLButtonElement;
    expect(checkNowBtn?.textContent).toContain("Check now");
    await act(async () => checkNowBtn.click());
    expect(onCheckNow).toHaveBeenCalledTimes(1);

    // Open menu again and press Cancel.
    await act(async () => menuBtn.click());
    const cancelBtn = container.querySelector('[data-testid="bot-checkin-cancel"]') as HTMLButtonElement;
    expect(cancelBtn?.textContent).toContain("Cancel");
    await act(async () => cancelBtn.click());
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("hides the ellipsis menu for view-only devices and renders nothing when no check-in is scheduled", async () => {
    await act(async () => {
      root.render(
        <BotCheckInLine
          checkIn={{ nextAt: new Date(NOW + 3 * 60_000).toISOString(), remaining: 2 }}
          now={NOW}
          canDrive={false}
          connected
        />,
      );
    });
    expect(container.querySelector('[data-testid="bot-checkin-line"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="bot-checkin-menu"]')).toBeNull();

    await act(async () => {
      root.render(<BotCheckInLine checkIn={null} now={NOW} canDrive connected />);
    });
    expect(container.querySelector('[data-testid="bot-checkin-line"]')).toBeNull();
  });
});
