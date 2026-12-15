import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RawChannel } from "@novnc/novnc";
import { VncView, type VncActions } from "./VncView";

const mocks = vi.hoisted(() => ({
  copyText: vi.fn(async () => undefined),
  instances: [] as FakeRfb[],
}));

class FakeRfb extends EventTarget {
  viewOnly = false;
  qualityLevel = 0;
  compressionLevel = 0;
  scaleViewport = false;
  resizeSession = false;
  clipViewport = false;
  focusOnClick = false;
  background = "";
  focus = vi.fn();
  blur = vi.fn();
  disconnect = vi.fn();
  sendCredentials = vi.fn();
  clipboardPasteFrom = vi.fn();
  sendCtrlAltDel = vi.fn();
  sendKey = vi.fn();

  constructor(public target: HTMLElement, public url: string | RawChannel, public options?: unknown) {
    super();
    mocks.instances.push(this);
  }
}

vi.mock("@novnc/novnc", () => ({ default: FakeRfb }));
vi.mock("@/lib/clipboard", () => ({ copyText: mocks.copyText }));

beforeEach(() => {
  mocks.instances.length = 0;
  mocks.copyText.mockClear();
});

afterEach(() => {
  cleanup();
});

describe("VncView", () => {
  it("sets data-interactive, high-crispness defaults, Fit/1:1 viewport toggles, and skips auto-focus while typing elsewhere", async () => {
    const onFocusChange = vi.fn();
    const actionsRef: { current: VncActions | null } = { current: null };

    const input = document.createElement("input");
    document.body.append(input);
    input.focus();

    try {
      const { rerender } = render(
        <VncView
          port={5900}
          control
          fitMode="fit"
          quality="sharp"
          onFocusChange={onFocusChange}
          actionsRef={actionsRef}
        />,
      );

      await waitFor(() => expect(mocks.instances).toHaveLength(1));
      const rfb = mocks.instances[0];
      expect(rfb.qualityLevel).toBe(8);
      expect(rfb.compressionLevel).toBe(2);
      expect(rfb.scaleViewport).toBe(true);
      expect(rfb.clipViewport).toBe(false);

      const host = screen.getByTestId("vnc-view");
      expect(host.getAttribute("data-interactive")).toBe("true");

      // Connect while input elsewhere has focus -> must NOT steal focus!
      act(() => {
        rfb.dispatchEvent(new Event("connect"));
      });
      expect(rfb.focus).not.toHaveBeenCalled();

      // Switch to 1:1 and balanced quality dynamically.
      rerender(
        <VncView
          port={5900}
          control
          fitMode="1:1"
          quality="balanced"
          onFocusChange={onFocusChange}
          actionsRef={actionsRef}
        />,
      );
      expect(rfb.scaleViewport).toBe(false);
      expect(rfb.clipViewport).toBe(true);
      expect(rfb.qualityLevel).toBe(5);
      expect(rfb.compressionLevel).toBe(6);

      // Focus tracking and bidirectional clipboard + Ctrl+Alt+Del.
      fireEvent.focusIn(host);
      expect(onFocusChange).toHaveBeenLastCalledWith(true);

      act(() => {
        rfb.dispatchEvent(new CustomEvent("clipboard", { detail: { text: "remote-copy" } }));
      });
      expect(mocks.copyText).toHaveBeenCalledWith("remote-copy");

      actionsRef.current?.pasteText("local-paste");
      expect(rfb.clipboardPasteFrom).toHaveBeenCalledWith("local-paste");

      actionsRef.current?.sendCtrlAltDel();
      expect(rfb.sendCtrlAltDel).toHaveBeenCalledTimes(1);

      fireEvent.focusOut(host, { relatedTarget: input });
      expect(onFocusChange).toHaveBeenLastCalledWith(false);

      // Watch-only flips data-interactive to false and suppresses remote clipboard copy.
      rerender(
        <VncView
          port={5900}
          control={false}
          fitMode="1:1"
          quality="balanced"
          onFocusChange={onFocusChange}
          actionsRef={actionsRef}
        />,
      );
      expect(host.getAttribute("data-interactive")).toBe("false");
      mocks.copyText.mockClear();
      act(() => {
        rfb.dispatchEvent(new CustomEvent("clipboard", { detail: { text: "ignored-in-watch" } }));
      });
      expect(mocks.copyText).not.toHaveBeenCalled();
    } finally {
      input.remove();
    }
  });
});
