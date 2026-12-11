import "@testing-library/dom";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FileInput, ImageInput } from "@/lib/api";
import type { TabEntry } from "@/types/session";

vi.mock("@/icons", () => new Proxy({}, {
  has: () => true,
  get: (_, prop) => (prop === "then" || typeof prop === "symbol" ? undefined : prop === "__esModule" ? true : (props: Record<string, unknown>) => <svg {...props} />),
}));
vi.mock("@tauri-apps/api/webview", () => ({
  getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => []) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn() }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/components/chat/Dictation", () => ({
  DictationStatus: () => null,
  MicButton: () => null,
  useDictationInto: () => ({ dictating: false, state: { phase: "idle" }, toggle: vi.fn(), prepareSend: vi.fn(() => vi.fn()) }),
  useDictationShortcuts: vi.fn(),
}));
vi.mock("@/lib/hotkeys", () => ({ keycaps: () => [], useHotkey: vi.fn(), useShortcut: vi.fn(), useShortcutKeys: () => [], useShortcutKeycaps: () => () => [] }));
vi.mock("@/lib/models", async (original) => ({
  ...(await original<typeof import("@/lib/models")>()),
  EFFORT_LABEL: {},
  PERMISSION_MODES: [{ id: "auto", label: "Auto", hint: "" }],
  refreshModels: vi.fn(),
  upgradeHint: () => null,
  useModels: () => [],
  useModelsLoaded: () => false,
}));
vi.mock("@/lib/dialogs", () => ({ chooseMode: vi.fn() }));

import { Composer } from "./Composer";
import { clearPendingComposerFilesForTest, enqueueComposerFiles } from "@/lib/browserAnnotations";

const makeTab = (id: string): TabEntry => ({
  id,
  harness: "claude",
  model: "default",
  permissionMode: "auto",
  status: "idle",
  created: "2026-11-28T00:00:00Z",
  modified: "2026-11-28T00:00:00Z",
});

function TestComposer({
  tabId,
  initialDraft,
  imagesOnly = false,
  onSend,
}: {
  tabId: string;
  initialDraft: string;
  imagesOnly?: boolean;
  onSend: (text: string, images: ImageInput[], alternate?: boolean, files?: FileInput[]) => void;
}) {
  const [draft, setDraft] = useState(initialDraft);
  return (
    <Composer
      tab={makeTab(tabId)}
      busy={false}
      draft={draft}
      attachFiles={!imagesOnly}
      onDraftChange={setDraft}
      onSend={onSend}
      onStop={vi.fn()}
      onSetModel={vi.fn()}
      onSetEffort={vi.fn()}
      onSetMode={vi.fn()}
    />
  );
}

describe("Composer browser annotation image handoff (PRO-250)", () => {
  beforeEach(() => clearPendingComposerFilesForTest());
  afterEach(() => {
    cleanup();
    clearPendingComposerFilesForTest();
  });

  it("attaches queued screenshot PNGs as real ImageInput blocks with a thumbnail preview and sends them via images (not files)", async () => {
    const onSend = vi.fn();
    const pngBase64 = "iVBORw0KGgo=";
    enqueueComposerFiles("tab-local", [{ name: "browser-notes-2026.png", data: pngBase64, mediaType: "image/png" }]);

    render(
      <TestComposer
        tabId="tab-local"
        initialDraft={"Browser notes for http://localhost:5173/:\n1. [Box] Fix button alignment"}
        onSend={onSend}
      />,
    );

    const preview = await screen.findByAltText("browser-notes-2026.png");
    expect(preview.getAttribute("src")).toBe(`data:image/png;base64,${pngBase64}`);

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const [text, images, , files] = onSend.mock.calls[0];
    expect(text).toContain("Browser notes for http://localhost:5173/:");
    expect(text).toContain("1. [Box] Fix button alignment");
    expect(images).toEqual([
      { mediaType: "image/png", data: pngBase64, name: "browser-notes-2026.png" },
    ]);
    expect(files ?? []).toEqual([]);
  });

  it("also attaches queued screenshot PNGs as real ImageInput blocks on imagesOnly cloud tabs", async () => {
    const onSend = vi.fn();
    const pngBase64 = "iVBORw0KGgo=";
    enqueueComposerFiles("tab-cloud", [{ name: "browser-notes-cloud.png", data: pngBase64, mediaType: "image/png" }]);

    render(
      <TestComposer
        tabId="tab-cloud"
        initialDraft="Browser notes for https://app.example.com/"
        imagesOnly
        onSend={onSend}
      />,
    );

    const preview = await screen.findByAltText("browser-notes-cloud.png");
    expect(preview.getAttribute("src")).toBe(`data:image/png;base64,${pngBase64}`);

    fireEvent.click(screen.getByRole("button", { name: "Send" }));

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const [, images, , files] = onSend.mock.calls[0];
    expect(images).toEqual([
      { mediaType: "image/png", data: pngBase64, name: "browser-notes-cloud.png" },
    ]);
    expect(files ?? []).toEqual([]);
  });
});
