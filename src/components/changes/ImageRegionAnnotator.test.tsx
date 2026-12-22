import { cleanup, fireEvent, render as baseRender, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ImageRegionAnnotator } from "./ImageRegionAnnotator";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

afterEach(cleanup);

function mockOverlayBounds(el: HTMLElement) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    left: 0,
    top: 0,
    right: 400,
    bottom: 200,
    width: 400,
    height: 200,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
}

describe("ImageRegionAnnotator", () => {
  it("creates numbered regions via click-drag, edits notes, reorders/deletes pins, and serializes to chat", () => {
    const onSendToChat = vi.fn();

    render(
      <ImageRegionAnnotator
        src="data:image/png;base64,iVBORw0KGgo="
        alt="Dashboard screenshot"
        imageId="dashboard.png"
        imageLabel="Dashboard"
        naturalWidth={800}
        naturalHeight={400}
        onSendToChat={onSendToChat}
      />,
    );

    const overlay = screen.getByTestId("image-region-overlay");
    mockOverlayBounds(overlay);

    // Drag region #1: (40, 20) -> (160, 100) => x=0.1, y=0.1, w=0.3, h=0.4
    fireEvent.mouseDown(overlay, { button: 0, clientX: 40, clientY: 20 });
    fireEvent.mouseMove(overlay, { clientX: 160, clientY: 100 });
    fireEvent.mouseUp(overlay, { clientX: 160, clientY: 100 });

    expect(screen.getByTestId("region-pin-1")).toBeTruthy();
    expect(screen.getByTestId("region-rect-1").getAttribute("x")).toBe("100");
    expect(screen.getByTestId("region-rect-1").getAttribute("y")).toBe("100");
    expect(screen.getByTestId("region-rect-1").getAttribute("width")).toBe("300");
    expect(screen.getByTestId("region-rect-1").getAttribute("height")).toBe("400");

    fireEvent.change(screen.getByRole("textbox", { name: "Label for region #1" }), {
      target: { value: "Header" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Note for region #1" }), {
      target: { value: "Reduce top padding" },
    });

    // Drag region #2: (200, 100) -> (360, 180) => x=0.5, y=0.5, w=0.4, h=0.4
    fireEvent.mouseDown(overlay, { button: 0, clientX: 200, clientY: 100 });
    fireEvent.mouseMove(overlay, { clientX: 360, clientY: 180 });
    fireEvent.mouseUp(overlay, { clientX: 360, clientY: 180 });

    expect(screen.getByTestId("region-pin-2")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Note for region #2" }), {
      target: { value: "Chart legend overlaps axis" },
    });

    // Reorder region #2 up -> becomes #1!
    fireEvent.click(screen.getByRole("button", { name: "Move region #2 up" }));
    expect(
      (screen.getByRole("textbox", { name: "Note for region #1" }) as HTMLTextAreaElement).value,
    ).toBe("Chart legend overlaps axis");
    expect(
      (screen.getByRole("textbox", { name: "Note for region #2" }) as HTMLTextAreaElement).value,
    ).toBe("Reduce top padding");

    // Send both annotations to chat -> verify structured coordinates + labels.
    fireEvent.click(screen.getByRole("button", { name: "Send 2 annotations to Chat" }));
    expect(onSendToChat).toHaveBeenCalledTimes(1);
    const [prompt, sentList] = onSendToChat.mock.calls[0];
    expect(sentList).toHaveLength(2);
    expect(prompt).toContain("Image annotations for `Dashboard` (800x400px):");
    expect(prompt).toContain("Region #1");
    expect(prompt).toContain("Chart legend overlaps axis");
    expect(prompt).toContain("Region #2 (Header)");
    expect(prompt).toContain("Reduce top padding");

    // Delete region #1 -> remaining item re-numbered back to #1.
    fireEvent.click(screen.getByRole("button", { name: "Delete region #1" }));
    expect(screen.queryByTestId("region-pin-2")).toBeNull();
    expect(screen.getByTestId("region-pin-1")).toBeTruthy();
    expect(
      (screen.getByRole("textbox", { name: "Note for region #1" }) as HTMLTextAreaElement).value,
    ).toBe("Reduce top padding");
  });

  it("ignores accidental tiny drags below minimum normalized size", () => {
    render(
      <ImageRegionAnnotator
        src="data:image/png;base64,iVBORw0KGgo="
        imageId="tiny.png"
      />,
    );
    const overlay = screen.getByTestId("image-region-overlay");
    mockOverlayBounds(overlay);

    fireEvent.mouseDown(overlay, { button: 0, clientX: 50, clientY: 50 });
    fireEvent.mouseUp(overlay, { clientX: 51, clientY: 50 });

    expect(screen.queryByTestId("region-pin-1")).toBeNull();
  });

  it("shows live drag coordinates, selected region popover preview, and clears all annotations", () => {
    render(
      <ImageRegionAnnotator
        src="data:image/png;base64,iVBORw0KGgo="
        imageId="modal.png"
        naturalWidth={800}
        naturalHeight={400}
      />,
    );
    const overlay = screen.getByTestId("image-region-overlay");
    mockOverlayBounds(overlay);

    // During drag, live coordinate readout appears.
    fireEvent.mouseDown(overlay, { button: 0, clientX: 40, clientY: 20 });
    fireEvent.mouseMove(overlay, { clientX: 160, clientY: 100 });
    expect(screen.getByTestId("region-draft-rect")).toBeTruthy();
    expect(screen.getByTestId("region-draft-coords")).toBeTruthy();
    fireEvent.mouseUp(overlay, { clientX: 160, clientY: 100 });

    // Adding a label/note surfaces the compact floating preview popover for the selected pin.
    fireEvent.change(screen.getByRole("textbox", { name: "Label for region #1" }), {
      target: { value: "CTA Button" },
    });
    expect(screen.getByTestId("region-popover-1").textContent).toContain("CTA Button");

    // Clear removes all regions.
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByTestId("region-pin-1")).toBeNull();
    expect(screen.queryByTestId("image-region-list")).toBeNull();
  });
});
