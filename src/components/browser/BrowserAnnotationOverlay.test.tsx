import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserAnnotation, PageElement } from "@/lib/browserAnnotations";
import { BrowserAnnotationOverlay } from "./BrowserAnnotationOverlay";

afterEach(cleanup);

function mockStageRect() {
  const stage = screen.getByTestId("annotation-stage");
  vi.spyOn(stage, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 400,
    bottom: 200,
    width: 400,
    height: 200,
    toJSON: () => ({}),
  });
  return stage;
}

function Harness({
  onSend = vi.fn(),
  onExit = vi.fn(),
  resolveSelector = vi.fn(async () => "button.submit"),
  resolveElement,
  onNotes,
}: {
  onSend?: () => void;
  onExit?: () => void;
  resolveSelector?: (pageId: string, x: number, y: number) => Promise<string | null>;
  resolveElement?: (pageId: string, x: number, y: number) => Promise<PageElement | null>;
  onNotes?: (notes: BrowserAnnotation[]) => void;
}) {
  const [notes, setNotes] = useState<BrowserAnnotation[]>([]);
  return (
    <BrowserAnnotationOverlay
      pageId="page-1"
      pageUrl="http://localhost:5173/settings"
      pageSize={{ width: 800, height: 400 }}
      frozenSrc="data:image/png;base64,iVBORw0KGgo="
      notes={notes}
      onNotesChange={(next) => { setNotes(next); onNotes?.(next); }}
      onSend={onSend}
      onExit={onExit}
      resolveSelector={resolveSelector}
      {...(resolveElement ? { resolveElement } : {})}
    />
  );
}

describe("BrowserAnnotationOverlay (PRO-250)", () => {
  it("supports Box, Arrow, and Pin markup with selector detection, editing, deleting, Clear all, and Send", async () => {
    const onSend = vi.fn();
    const resolveSelector = vi.fn(async (_pageId: string, x: number) =>
      x < 400 ? "button.submit" : "nav.header",
    );
    render(<Harness onSend={onSend} resolveSelector={resolveSelector} />);

    expect(screen.getByTestId("annotation-send-button")).toHaveProperty("disabled", true);
    const stage = mockStageRect();

    // 1. Draw a Box annotation on the left half.
    fireEvent.pointerDown(stage, { button: 0, clientX: 40, clientY: 40, pointerId: 1 });
    fireEvent.pointerMove(stage, { clientX: 160, clientY: 120, pointerId: 1 });
    fireEvent.pointerUp(stage, { clientX: 160, clientY: 120, pointerId: 1 });

    await waitFor(() => expect(screen.getByTestId("annotation-note-editor").textContent).toContain("button.submit"));
    fireEvent.change(screen.getByTestId("annotation-note-input"), { target: { value: "Make this button primary" } });
    fireEvent.click(screen.getByTestId("annotation-note-save"));

    expect(screen.getByTestId("annotation-note-item-1").textContent).toContain("Make this button primary");
    expect(screen.getByTestId("annotation-note-item-1").textContent).toContain("button.submit");
    expect(screen.getByTestId("annotation-send-button").textContent).toContain("Send 1 note to the agent");

    // 2. Switch to Arrow tool, drag, then Cancel.
    fireEvent.click(screen.getByTestId("annotation-tool-arrow"));
    expect(screen.getByTestId("annotation-tool-arrow").getAttribute("aria-checked")).toBe("true");
    fireEvent.pointerDown(stage, { button: 0, clientX: 200, clientY: 40, pointerId: 2 });
    fireEvent.pointerUp(stage, { clientX: 300, clientY: 80, pointerId: 2 });
    fireEvent.click(screen.getByTestId("annotation-note-cancel"));
    expect(screen.queryByTestId("annotation-note-editor")).toBeNull();
    expect(screen.getByTestId("annotation-send-button").textContent).toContain("Send 1 note to the agent");

    // 3. Switch to Pin tool on the right half and save with Enter.
    fireEvent.click(screen.getByTestId("annotation-tool-pin"));
    fireEvent.pointerDown(stage, { button: 0, clientX: 300, clientY: 100, pointerId: 3 });
    await waitFor(() => expect(screen.getByTestId("annotation-note-editor").textContent).toContain("nav.header"));
    const input = screen.getByTestId("annotation-note-input");
    fireEvent.change(input, { target: { value: "Tighten header height" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(screen.getByTestId("annotation-note-item-2").textContent).toContain("Tighten header height");
    expect(screen.getByTestId("annotation-send-button").textContent).toContain("Send 2 notes to the agent");

    // 4. Edit note 1 from the list.
    const editButtons = screen.getAllByRole("button", { name: "Edit note 1" });
    fireEvent.click(editButtons[editButtons.length - 1]);
    fireEvent.change(screen.getByTestId("annotation-note-input"), { target: { value: "Use accent button" } });
    fireEvent.click(screen.getByTestId("annotation-note-save"));
    expect(screen.getByTestId("annotation-note-item-1").textContent).toContain("Use accent button");

    // 5. Send notes.
    fireEvent.click(screen.getByTestId("annotation-send-button"));
    expect(onSend).toHaveBeenCalledTimes(1);

    // 6. Delete note 1 -> note 2 renumbers to 1.
    fireEvent.click(screen.getByRole("button", { name: "Delete note 1" }));
    expect(screen.getByTestId("annotation-note-item-1").textContent).toContain("Tighten header height");
    expect(screen.queryByTestId("annotation-note-item-2")).toBeNull();

    // 7. Clear all empties the list and disables Send.
    fireEvent.click(screen.getByTestId("annotation-clear-all"));
    expect(screen.queryByTestId("annotation-note-item-1")).toBeNull();
    expect(screen.getByTestId("annotation-send-button")).toHaveProperty("disabled", true);
  });

  it("closes the open note editor on first Escape and exits without sending on second Escape", () => {
    const onSend = vi.fn();
    const onExit = vi.fn();
    render(<Harness onSend={onSend} onExit={onExit} />);
    const stage = mockStageRect();

    fireEvent.click(screen.getByTestId("annotation-tool-pin"));
    fireEvent.pointerDown(stage, { button: 0, clientX: 120, clientY: 80, pointerId: 1 });
    expect(screen.getByTestId("annotation-note-editor")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("annotation-note-editor")).toBeNull();
    expect(onExit).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onSend).not.toHaveBeenCalled();
  });
});

describe("BrowserAnnotationOverlay: the Element tool (7.6)", () => {
  const element: PageElement = {
    selector: "main > button:nth-of-type(2)",
    tag: "button",
    text: "Save changes",
    html: '<button class="primary">Save changes</button>',
    rect: { x: 100, y: 50, width: 200, height: 40 },
  };

  it("outlines the element under the pointer and attaches it to the note a click starts", async () => {
    const resolveElement = vi.fn(async () => element);
    const onNotes = vi.fn();
    render(<Harness resolveElement={resolveElement} onNotes={onNotes} />);
    const stage = mockStageRect();
    fireEvent.click(screen.getByTestId("annotation-tool-element"));

    // Hovering asks the page what is under the pointer, in the page's own pixels, and outlines it.
    fireEvent.pointerMove(stage, { clientX: 100, clientY: 60 });
    await waitFor(() => expect(screen.getByTestId("annotation-element-outline")).toBeTruthy());
    expect(resolveElement).toHaveBeenCalledWith("page-1", 200, 120, false);
    const outline = screen.getByTestId("annotation-element-outline");
    expect([outline.style.left, outline.style.top, outline.style.width, outline.style.height]).toEqual(["12.5%", "12.5%", "25%", "10%"]);

    fireEvent.pointerDown(stage, { button: 0, clientX: 100, clientY: 60 });
    await waitFor(() => expect(screen.getByTestId("annotation-note-editor").textContent).toContain("main > button:nth-of-type(2)"));
    fireEvent.change(screen.getByTestId("annotation-note-input"), { target: { value: "Make it the primary button" } });
    fireEvent.click(screen.getByTestId("annotation-note-save"));

    const saved = onNotes.mock.calls.at(-1)![0] as BrowserAnnotation[];
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ tool: "element", selector: element.selector, element, start: { x: 0.125, y: 0.125 }, end: { x: 0.375, y: 0.225 } });
  });

  it("says it couldn't read the element when the page names none, and keeps the note an Element note where it was clicked (G48)", async () => {
    const onNotes = vi.fn();
    render(<Harness resolveElement={vi.fn(async () => null)} onNotes={onNotes} />);
    const stage = mockStageRect();
    fireEvent.click(screen.getByTestId("annotation-tool-element"));
    fireEvent.pointerDown(stage, { button: 0, clientX: 100, clientY: 60 });
    await waitFor(() => expect(screen.getByTestId("annotation-element-unread").textContent).toBe("Couldn’t read the element"));
    fireEvent.change(screen.getByTestId("annotation-note-input"), { target: { value: "Here" } });
    fireEvent.click(screen.getByTestId("annotation-note-save"));
    const saved = onNotes.mock.calls.at(-1)![0] as BrowserAnnotation[];
    expect(saved[0]).toMatchObject({ tool: "element", start: { x: 0.25, y: 0.3 }, end: { x: 0.25, y: 0.3 } });
    expect(saved[0].element ?? null).toBeNull();
  });

  it("keeps the annotation toolbar single-row (flex-nowrap) and uses max-h-full for the frozen screenshot", () => {
    render(<Harness />);
    const closeBtn = screen.getByTestId("annotation-close");
    const toolbar = closeBtn.closest("div.border-b")!;
    expect(toolbar.className).toContain("flex-nowrap");
    expect(screen.getByTestId("annotation-frozen-image").className).toContain("max-h-full");
  });
});
