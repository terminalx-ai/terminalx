// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatNote } from "../data/host-api";
import { SessionNotesDrawer } from "./SessionNotesDrawer";

vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../ui/LinkedText", () => ({
  LinkedText: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../ui/theme", () => ({
  useTheme: () => ({
    name: "Den",
    palette: {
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
vi.mock("react-native", () => {
  const Box = ({ children, accessibilityLabel, accessibilityRole }: { children?: ReactNode; accessibilityLabel?: string; accessibilityRole?: string }) => (
    <div aria-label={accessibilityLabel} role={accessibilityRole === "alert" ? "alert" : undefined}>{children}</div>
  );
  return {
    View: Box,
    Text: Box,
    ScrollView: Box,
    KeyboardAvoidingView: Box,
    Platform: { OS: "ios", select: ({ default: fallback }: Record<string, string>) => fallback },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Modal: ({ visible, children }: { visible: boolean; children?: ReactNode }) => (visible ? <div role="dialog">{children}</div> : null),
    TextInput: ({ value, onChangeText, placeholder, accessibilityLabel, editable = true }: any) => (
      <input
        aria-label={accessibilityLabel}
        value={value}
        disabled={!editable}
        placeholder={placeholder}
        onChange={(e) => onChangeText?.(e.currentTarget.value)}
      />
    ),
    Pressable: ({ children, onPress, disabled, accessibilityLabel }: any) => (
      <button type="button" disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}>
        {typeof children === "function" ? children({ pressed: false }) : children}
      </button>
    ),
  };
});

let root: Root;
let container: HTMLDivElement;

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

const SAMPLE_NOTES: ChatNote[] = [
  {
    id: "n-promoted",
    body: "Make sure git.commit rejects when no files are staged.",
    createdAt: Date.now() - 14 * 60 * 1000,
    author: { userId: "u1", displayName: "Paresh" },
    promotedTo: [{ tabId: "claude", seq: 42 }],
  },
  {
    id: "n-open",
    body: "Double-check WCAG AA contrast on Light Den badges.",
    createdAt: Date.now() - 2 * 60 * 1000,
    author: { userId: "u2", displayName: "Alex" },
  },
];

describe("SessionNotesDrawer (PRO-627)", () => {
  it("renders Promote to agent for Drivers, shows promoted badges, and posts new notes", async () => {
    const onPromote = vi.fn();
    const onPostNote = vi.fn(async () => true);

    await act(async () => {
      root.render(
        <SessionNotesDrawer
          visible
          notes={SAMPLE_NOTES}
          tabId="claude"
          agentLabel="Claude Code"
          canDrive
          connected
          onPromote={onPromote}
          onPostNote={onPostNote}
          onClose={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("Session notes");
    expect(container.textContent).toContain("Promoted to Claude Code · #42");

    const promoteButtons = [...container.querySelectorAll('button[aria-label="Promote note to agent"]')];
    expect(promoteButtons).toHaveLength(1);
    await act(async () => {
      (promoteButtons[0] as HTMLButtonElement).click();
    });
    expect(onPromote).toHaveBeenCalledWith(SAMPLE_NOTES[1]);

    // Post a new note from the drawer composer
    const input = container.querySelector('input[aria-label="Add a note for this session"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "Check light theme too");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const postBtn = container.querySelector('button[aria-label="Post note"]') as HTMLButtonElement;
    await act(async () => postBtn.click());
    expect(onPostNote).toHaveBeenCalledWith("Check light theme too");
  });

  it("hides all Promote to agent buttons on Viewer scope", async () => {
    await act(async () => {
      root.render(
        <SessionNotesDrawer
          visible
          notes={SAMPLE_NOTES}
          tabId="claude"
          agentLabel="Claude Code"
          canDrive={false}
          connected
          onPromote={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain("view-only mode");
    expect(container.textContent).toContain("Promoted to Claude Code · #42");
    expect(container.querySelectorAll('button[aria-label="Promote note to agent"]')).toHaveLength(0);
    expect(container.textContent).not.toContain("Promote to agent");
  });
});
