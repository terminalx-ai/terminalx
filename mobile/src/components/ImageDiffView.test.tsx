// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceRpcError, type WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { RemoteGit } from "@terminalx/portable/workspaceGit";
import { DiffViewer } from "./DiffViewer";
import { ImageDiffView, isImagePath } from "./ImageDiffView";

const themeState = vi.hoisted(() => ({ scheme: "dark" as "dark" | "light" }));

vi.mock("react-native", () => {
  const Box = ({ children, accessibilityLabel, accessibilityRole }: { children?: ReactNode; accessibilityLabel?: string; accessibilityRole?: string }) => (
    <div aria-label={accessibilityLabel} role={accessibilityRole === "alert" ? "alert" : undefined}>{children}</div>
  );
  return {
    View: Box,
    Text: Box,
    ScrollView: Box,
    Image: ({ source, accessibilityLabel }: { source?: { uri?: string }; accessibilityLabel?: string }) => (
      <img src={source?.uri} alt={accessibilityLabel ?? ""} />
    ),
    Platform: { OS: "ios", select: ({ default: fallback }: Record<string, string>) => fallback },
    useColorScheme: () => themeState.scheme,
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, disabled, accessibilityLabel, accessibilityRole, accessibilityState }: any) => (
      <button
        type="button"
        role={accessibilityRole === "tab" ? "tab" : "button"}
        disabled={disabled}
        aria-label={accessibilityLabel}
        aria-selected={accessibilityState?.selected}
        onClick={onPress}
      >
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
    FlatList: ({ data, renderItem }: any) => (
      <div>{(data ?? []).map((item: unknown, index: number) => <div key={index}>{renderItem({ item, index })}</div>)}</div>
    ),
  };
});

vi.mock("../ui/theme", () => ({
  useTheme: () => ({
    name: "Den",
    palette:
      themeState.scheme === "light"
        ? {
            page: "#f8f7f4",
            card: "#ffffff",
            raised: "#f2f0ec",
            selected: "#e5e1da",
            ink: "#29282b",
            muted: "#706d70",
            faint: "#999599",
            accent: "#a96f27",
            accentInk: "#ffffff",
            success: "#14532d",
            warning: "#78350f",
            info: "#1e40af",
            danger: "#991b1b",
            border: "#706d7035",
            terminal: "#171719",
          }
        : {
            page: "#111113",
            card: "#1a1a1d",
            raised: "#212124",
            selected: "#2c2c30",
            ink: "#f2f2f3",
            muted: "#a0a0a6",
            faint: "#6b6b72",
            accent: "#e3b45e",
            accentInk: "#1a1204",
            success: "#55b979",
            warning: "#d6a744",
            info: "#5b8def",
            danger: "#db695f",
            border: "#ffffff1a",
            terminal: "#050506",
          },
  }),
}));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  themeState.scheme = "dark";
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const button = (label: string) =>
  [...container.querySelectorAll("button")].find(
    (el) => el.getAttribute("aria-label") === label || el.textContent === label,
  );

describe("ImageDiffView & DiffViewer image diff support (PRO-627)", () => {
  it("recognizes supported image paths accurately", () => {
    expect(isImagePath("assets/live-activity-badge.png")).toBe(true);
    expect(isImagePath("public/hero.WEBP")).toBe(true);
    expect(isImagePath("icons/logo.svg")).toBe(true);
    expect(isImagePath("src/app.tsx")).toBe(false);
    expect(isImagePath("README")).toBe(false);
  });

  it("loads before/after images via git.mediaContent and switches between Side by side, Before / After, and Overlay", async () => {
    const loadMedia = vi.fn(async (_path: string, tree?: string | null) => {
      if (tree === "HEAD") return { data: "AQIDBA==", mime: "image/png" };
      return { data: "AQIDBAUGBwg=", mime: "image/png" };
    });

    await act(async () => {
      root.render(
        <ImageDiffView
          path="mobile/assets/live-activity-badge.png"
          status="modified"
          loadMedia={loadMedia}
          baseRef="HEAD"
          headRef={null}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelectorAll("img")).toHaveLength(2);
    });

    expect(loadMedia).toHaveBeenCalledWith("mobile/assets/live-activity-badge.png", "HEAD");
    expect(loadMedia).toHaveBeenCalledWith("mobile/assets/live-activity-badge.png", null);
    expect(container.textContent).toContain("image/png");
    expect(container.textContent).toContain("Before · HEAD");
    expect(container.textContent).toContain("After · Working");

    // Quick toggle to Before / After
    await act(async () => button("Show Before")!.click());
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.querySelector('img[alt="Before image"]')).not.toBeNull();

    await act(async () => button("Show After")!.click());
    expect(container.querySelector('img[alt="After image"]')).not.toBeNull();

    // Switch to Overlay
    await act(async () => button("Overlay")!.click());
    expect(container.querySelector('img[alt="Before image layer"]')).not.toBeNull();
    expect(container.querySelector('img[alt="After image layer"]')).not.toBeNull();
  });

  it("renders a graceful oversized payload fallback when git.mediaContent exceeds transport limits", async () => {
    themeState.scheme = "light";
    const loadMedia = vi.fn(async () => {
      throw new WorkspaceRpcError("too_large", "Image exceeds 1 MB Relay frame limit", "git.mediaContent");
    });

    await act(async () => {
      root.render(
        <ImageDiffView
          path="assets/huge-banner.png"
          status="modified"
          loadMedia={loadMedia}
          baseRef="HEAD"
          headRef={null}
          transport={() => "relay"}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.textContent).toContain("Image too large to preview");
      expect(container.textContent).toContain("Image exceeds 1 MB Relay frame limit");
      expect(button("Retry image preview")).toBeDefined();
    });
    expect(container.querySelectorAll("img")).toHaveLength(0);
  });

  it("automatically routes image files in DiffViewer to ImageDiffView via git.mediaContent without calling git.fileContents", async () => {
    const call = vi.fn(async (method: string) => {
      if (method === "git.mediaContent") return { data: "AQIDBA==", mime: "image/png" };
      throw new Error(`Unexpected ${method}`);
    });
    const git = new RemoteGit({ call, mutate: vi.fn() } as unknown as WorkspaceRpcClient, ".");

    await act(async () => {
      root.render(
        <DiffViewer
          git={git}
          files={[{ path: "assets/badge.png", status: "modified", additions: 0, deletions: 0 }]}
          baseRef="HEAD"
          headRef={null}
        />,
      );
    });

    await vi.waitFor(() => {
      expect(container.querySelectorAll("img")).toHaveLength(2);
    });
    expect(call).toHaveBeenCalledWith("git.mediaContent", expect.objectContaining({ path: "assets/badge.png" }));
    expect(call).not.toHaveBeenCalledWith("git.fileContents", expect.anything());
  });
});
