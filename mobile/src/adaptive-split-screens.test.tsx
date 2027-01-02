// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FOLDABLE_SPLIT_MIN_WIDTH, MIN_SPLIT_HEIGHT } from "@mobile/ui/layout-breakpoints";
import { themePalette } from "@mobile/ui/theme";

const mocks = vi.hoisted(() => ({
  theme: { name: "Den" as const, scheme: "dark" as "dark" | "light", palette: {} as any },
  windowDims: { width: 390, height: 844, scale: 3, fontScale: 1 },
}));

vi.mock("react-native", async () => {
  const native = await import("@mobile/ui/testing/native");
  const flatten = (value: unknown): Record<string, unknown> => {
    if (!value) return {};
    if (Array.isArray(value)) return Object.assign({}, ...value.map(flatten));
    return typeof value === "object" ? (value as Record<string, unknown>) : {};
  };
  const ScrollViewWithContentStyle = ({ contentContainerStyle, children, testID }: { contentContainerStyle?: unknown; children?: ReactNode; testID?: string }) => {
    const flat = flatten(contentContainerStyle);
    const pb = typeof flat.paddingBottom === "number" ? `${flat.paddingBottom}px` : undefined;
    return <div data-testid={testID} style={pb ? { paddingBottom: pb } : undefined}>{children}</div>;
  };
  return {
    ...native,
    ScrollView: ScrollViewWithContentStyle,
    useWindowDimensions: () => mocks.windowDims,
  };
});
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 24, bottom: 20, left: 0, right: 0 }),
}));
vi.mock("@mobile/ui/glass", () => ({
  Glass: ({ children }: { children: ReactNode }) => <>{children}</>,
  GlassIconButton: ({ testID, label, onPress }: { testID?: string; label: string; onPress: () => void }) => (
    <button data-testid={testID} aria-label={label} onClick={onPress}>{label}</button>
  ),
}));
vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => ({}) }));
vi.mock("@mobile/ui/theme", async () => {
  const actual = await vi.importActual<typeof import("@mobile/ui/theme")>("@mobile/ui/theme");
  return { ...actual, useTheme: () => mocks.theme };
});
vi.mock("@mobile/ui/notifications/SessionNotifications", () => ({
  MutedMark: () => null,
  useSessionOverride: () => "default",
}));

import { AdaptiveSplitLayout } from "@mobile/components/stats-previews/AdaptiveSplitLayout";
import { Screen } from "@mobile/ui/primitives";
import { ScreenHeader } from "@mobile/ui/SessionChrome";
import { SessionListRow } from "@mobile/ui/SessionListRow";
import { SplitDetailPlaceholder, useSplitPane } from "@mobile/ui/split-pane-context";
import { InTabs, TabBarInset } from "@mobile/ui/tab-bar-inset";
import { requestSplitSession, takeSplitSession } from "@mobile/state/split-session-handoff";
import type { ChatRow } from "@mobile/data/session-list";

let root: Root | null = null;
let container: HTMLDivElement | null = null;

async function render(node: ReactNode) {
  if (!container) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    root!.render(node);
  });
}

afterEach(async () => {
  takeSplitSession();
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  if (container) {
    container.remove();
    container = null;
  }
});

beforeEach(() => {
  mocks.theme.palette = themePalette("Den", "dark");
  mocks.windowDims = { width: 390, height: 844, scale: 3, fontScale: 1 };
});

function ProbeDetail({ onBack }: { onBack: () => void }) {
  const split = useSplitPane();
  return (
    <div>
      <ScreenHeader title="Session Detail" subtitle="terminalx-app" onBack={onBack} />
      <span data-testid="split-probe">
        {`${split.isEmbeddedInSplit ? "embedded" : "standalone"}:${split.formFactor}:${split.sidebarCollapsed ? "collapsed" : "open"}`}
      </span>
    </div>
  );
}

describe("Adaptive List + Detail Split Layout (Tablets, iPad, Foldables & iPhone Duo)", () => {
  it("renders compact single-column on iPhone portrait & landscape, and activates split on iPhone Duo / Foldable / iPad / Android Tablet", async () => {
    const onBack = vi.fn();
    const onToggle = vi.fn();
    const opts = { splitMinWidth: FOLDABLE_SPLIT_MIN_WIDTH, minSplitHeight: MIN_SPLIT_HEIGHT };

    // iPhone 17 Pro Max portrait (440x956) -> compact
    mocks.windowDims = { width: 440, height: 956, scale: 3, fontScale: 1 };
    await render(
      <AdaptiveSplitLayout
        options={opts}
        onToggleSidebar={onToggle}
        master={<div data-testid="master-col">List</div>}
        detail={<ProbeDetail onBack={onBack} />}
      />,
    );
    expect(container!.querySelector('[data-testid="master-col"]')).not.toBeNull();
    expect(container!.querySelector('[data-testid="split-probe"]')).toBeNull();

    // iPhone 17 Pro Max landscape (956x440) -> stays compact (height < 480)
    mocks.windowDims = { width: 956, height: 440, scale: 3, fontScale: 1 };
    await render(
      <AdaptiveSplitLayout
        options={opts}
        onToggleSidebar={onToggle}
        master={<div data-testid="master-col">List</div>}
        detail={<ProbeDetail onBack={onBack} />}
      />,
    );
    expect(container!.querySelector('[data-testid="split-probe"]')).toBeNull();

    // iPhone Duo unfolded (720x780) -> foldable split with sidebar toggle replacing Back
    mocks.windowDims = { width: 720, height: 780, scale: 3, fontScale: 1 };
    await render(
      <AdaptiveSplitLayout
        options={opts}
        onToggleSidebar={onToggle}
        master={<div data-testid="master-col">List</div>}
        detail={<ProbeDetail onBack={onBack} />}
      />,
    );
    expect(container!.querySelector('[data-testid="master-col"]')).not.toBeNull();
    expect(container!.querySelector('[data-testid="split-probe"]')?.textContent).toBe("embedded:foldable:open");
    const toggleBtn = container!.querySelector('[data-testid="split-sidebar-toggle"]') as HTMLElement | null;
    expect(toggleBtn).not.toBeNull();
    await act(async () => {
      toggleBtn!.click();
    });
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onBack).not.toHaveBeenCalled();

    // Pixel Tablet landscape (1280x800) -> desktop split + auxiliary pane
    mocks.windowDims = { width: 1280, height: 800, scale: 2, fontScale: 1 };
    await render(
      <AdaptiveSplitLayout
        options={opts}
        onToggleSidebar={onToggle}
        master={<div data-testid="master-col">List</div>}
        detail={<ProbeDetail onBack={onBack} />}
        auxiliary={<div data-testid="aux-col">Diff</div>}
      />,
    );
    expect(container!.querySelector('[data-testid="split-probe"]')?.textContent).toBe("embedded:desktop:open");
    expect(container!.querySelector('[data-testid="aux-col"]')).not.toBeNull();
  });

  it("shows SplitDetailPlaceholder when unselected and highlights active SessionListRow", async () => {
    const onAction = vi.fn();
    mocks.windowDims = { width: 834, height: 1194, scale: 2, fontScale: 1 }; // iPad Pro 11-inch portrait
    await render(
      <AdaptiveSplitLayout
        options={{ splitMinWidth: FOLDABLE_SPLIT_MIN_WIDTH, minSplitHeight: MIN_SPLIT_HEIGHT }}
        master={<div data-testid="master-col">Empty list</div>}
        hasSelection={false}
        detail={<div data-testid="detail-col">Should hide</div>}
        emptyDetail={
          <SplitDetailPlaceholder
            title="Select a session"
            detail="Pick a session from the left."
            actionLabel="New session"
            onAction={onAction}
          />
        }
      />,
    );
    expect(container!.querySelector('[data-testid="detail-col"]')).toBeNull();
    expect(container!.querySelector('[data-testid="split-detail-placeholder"]')?.textContent).toContain("Select a session");

    const row: ChatRow = {
      key: "s-1",
      name: "Refactor layout",
      branched: true,
      needsYou: false,
      pinnedRank: null,
      aside: false,
      manualStatus: null, bot: null,
      session: {
        id: "s-1",
        title: "Refactor layout",
        project: "terminalx-app",
        kind: "worktree",
        tabs: [{ id: "t-1", harness: "claude", title: "Claude", status: "running", updatedAt: 1000 }],
        updatedAt: 1000,
      } as any,
      title: "Refactor layout",
      branch: "feat/split-view",
      tabId: "t-1",
      tabs: [{ id: "t-1", name: "Claude", status: { mark: "working", words: "Working", status: { icon: "working" } } as any, time: 1000 }],
      status: { mark: "working", words: "Working", status: { icon: "working" } } as any,
      liveStatus: "running",
      unread: false,
      pinned: false,
      archived: false,
      time: 1000,
    };

    await render(
      <SessionListRow row={row} hostId="h-1" first last active onOpen={vi.fn()} />,
    );
    expect(container!.querySelector('[data-testid="session-row-active-bar-s-1"]')).not.toBeNull();
  });

  it("offers a Show sidebar recovery button in SplitDetailPlaceholder when sidebar is collapsed", async () => {
    const onToggle = vi.fn();
    mocks.windowDims = { width: 1024, height: 768, scale: 2, fontScale: 1 };
    await render(
      <AdaptiveSplitLayout
        options={{ splitMinWidth: FOLDABLE_SPLIT_MIN_WIDTH, minSplitHeight: MIN_SPLIT_HEIGHT }}
        sidebarCollapsed
        onToggleSidebar={onToggle}
        master={<div data-testid="master-col">List</div>}
        hasSelection={false}
        detail={<div data-testid="detail-col">Hidden</div>}
        emptyDetail={
          <SplitDetailPlaceholder
            title="Select a session"
            detail="Pick a session from the left."
          />
        }
      />,
    );
    expect(container!.querySelector('[data-testid="master-col"]')).toBeNull();
    const recoverBtn = container!.querySelector('[data-testid="split-placeholder-show-sidebar"]') as HTMLElement | null;
    expect(recoverBtn).not.toBeNull();
    await act(async () => {
      recoverBtn!.click();
    });
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it("hands off selected session one-shot from Machines split pane to Sessions split pane", () => {
    expect(takeSplitSession()).toBeNull();
    requestSplitSession({ sessionId: "s-42", tabId: "t-1", hostId: "h-1", title: "Live work" });
    expect(takeSplitSession()).toEqual({
      sessionId: "s-42",
      tabId: "t-1",
      hostId: "h-1",
      title: "Live work",
    });
    expect(takeSplitSession()).toBeNull();
  });

  it("preserves TabBarInset bottom clearance for Screen inside embedded split detail panes", async () => {
    mocks.windowDims = { width: 768, height: 1024, scale: 2, fontScale: 1 };
    await render(
      <InTabs.Provider value={true}>
        <TabBarInset.Provider value={82}>
          <AdaptiveSplitLayout
            options={{ splitMinWidth: FOLDABLE_SPLIT_MIN_WIDTH, minSplitHeight: MIN_SPLIT_HEIGHT }}
            master={<div data-testid="master-col">List</div>}
            detail={
              <Screen testID="embedded-detail-screen">
                <div>Settings content</div>
              </Screen>
            }
          />
        </TabBarInset.Provider>
      </InTabs.Provider>,
    );
    const scrollEl = container!.querySelector('[data-testid="embedded-detail-screen"]') as HTMLElement | null;
    expect(scrollEl).not.toBeNull();
    // 82px floating tab bar inset + 24px breathing room = 106px (never drops back to insets.bottom + 24 = 44px)
    expect(scrollEl!.style.paddingBottom).toBe("106px");
  });
});
