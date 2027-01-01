import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ElementAnnotationTarget } from "@/lib/reactFiberAnnotator";
import { VisualAnnotatorOverlay } from "./VisualAnnotatorOverlay";

afterEach(cleanup);

const SAMPLE_TARGET: ElementAnnotationTarget = {
  componentName: "BillingCard",
  source: { fileName: "src/components/BillingCard.tsx", lineNumber: 42, columnNumber: 6 },
  ownerStack: [
    { name: "BillingCard", source: { fileName: "src/components/BillingCard.tsx", lineNumber: 42 } },
    { name: "SettingsPage", source: { fileName: "src/pages/SettingsPage.tsx", lineNumber: 18 } },
  ],
  selector: '[data-testid="upgrade-cta"]',
  tagName: "button",
  ariaRole: "button",
  ariaName: "Upgrade plan",
  textPreview: "Upgrade plan",
  rect: { x: 100, y: 80, width: 140, height: 36 },
};

const TOP_EDGE_TARGET: ElementAnnotationTarget = {
  ...SAMPLE_TARGET,
  componentName: "TopNavBar",
  source: { fileName: "src/components/TopNavBar.tsx", lineNumber: 12, columnNumber: 2 },
  selector: "header.top-nav",
  rect: { x: 0, y: 4, width: 420, height: 40 },
};

describe("VisualAnnotatorOverlay (PRO-615)", () => {
  it("highlights hovered React components, saves notes, and emits exact ComponentName (file:line) blocks to prompt", async () => {
    const inspectPoint = vi.fn(async () => SAMPLE_TARGET);
    const onEmitToPrompt = vi.fn();
    const onClose = vi.fn();

    render(
      <VisualAnnotatorOverlay
        active
        pageUrl="http://localhost:5173/settings"
        inspectPoint={inspectPoint}
        onEmitToPrompt={onEmitToPrompt}
        onClose={onClose}
      />,
    );

    const stage = screen.getByTestId("visual-annotator-stage");
    expect(screen.getByTestId("visual-annotator-emit")).toHaveProperty("disabled", true);

    // Hover highlights component with file:line badge
    fireEvent.mouseMove(stage, { clientX: 140, clientY: 95 });
    await waitFor(() =>
      expect(screen.getByTestId("visual-annotator-hovered-badge").textContent).toBe(
        "BillingCard (src/components/BillingCard.tsx:42)",
      ),
    );
    expect(screen.getByTestId("visual-annotator-highlight")).toBeTruthy();

    // Click selects component and opens note editor
    fireEvent.click(stage, { clientX: 140, clientY: 95 });
    await waitFor(() => expect(screen.getByTestId("visual-annotator-editor")).toBeTruthy());
    expect(screen.getByTestId("visual-annotator-editor-heading").textContent).toBe(
      "BillingCard (src/components/BillingCard.tsx:42)",
    );
    expect(screen.getByTestId("visual-annotator-owner-stack").textContent).toBe(
      "SettingsPage > BillingCard",
    );

    const input = screen.getByTestId("visual-annotator-note-input");
    fireEvent.change(input, { target: { value: "Make CTA button high contrast" } });
    fireEvent.click(screen.getByTestId("visual-annotator-save"));

    expect(screen.getByTestId("visual-annotator-item-1").textContent).toContain(
      "BillingCard (src/components/BillingCard.tsx:42)",
    );
    expect(screen.getByTestId("visual-annotator-item-1").textContent).toContain(
      "Make CTA button high contrast",
    );

    // Emit straight into active chat prompt
    fireEvent.click(screen.getByTestId("visual-annotator-emit"));
    await waitFor(() => expect(onEmitToPrompt).toHaveBeenCalledTimes(1));
    const [promptBlock, emittedList] = onEmitToPrompt.mock.calls[0];
    expect(promptBlock).toContain("BillingCard (src/components/BillingCard.tsx:42)");
    expect(promptBlock).toContain("Note: Make CTA button high contrast");
    expect(promptBlock).toContain("SettingsPage > BillingCard");
    expect(emittedList).toHaveLength(1);
  });

  it("gives its toolbar a ground of its own, for the page under it can have any colour", () => {
    render(<VisualAnnotatorOverlay active inspectPoint={() => SAMPLE_TARGET} onEmitToPrompt={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByTestId("visual-annotator-toolbar").className).toMatch(/(^| )bg-background\/95( |$)/);
  });

  it("closes open note editor on first Escape and exits overlay on second Escape", async () => {
    const onClose = vi.fn();
    render(
      <VisualAnnotatorOverlay
        active
        inspectPoint={() => SAMPLE_TARGET}
        onEmitToPrompt={vi.fn()}
        onClose={onClose}
      />,
    );

    const stage = screen.getByTestId("visual-annotator-stage");
    fireEvent.click(stage, { clientX: 120, clientY: 90 });
    await waitFor(() => expect(screen.getByTestId("visual-annotator-editor")).toBeTruthy());

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("visual-annotator-editor")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("flips floating component tag below top-edge targets and opens editor when clicking a saved pin", async () => {
    const onEmitToPrompt = vi.fn();
    render(
      <VisualAnnotatorOverlay
        active
        inspectPoint={() => TOP_EDGE_TARGET}
        onEmitToPrompt={onEmitToPrompt}
      />,
    );

    const stage = screen.getByTestId("visual-annotator-stage");
    fireEvent.mouseMove(stage, { clientX: 20, clientY: 12 });
    const tag = await screen.findByTestId("visual-annotator-floating-tag");
    expect(tag.className).toContain("top-full");

    // Save annotation via Enter key
    fireEvent.click(stage, { clientX: 20, clientY: 12 });
    const input = await screen.findByTestId("visual-annotator-note-input");
    fireEvent.change(input, { target: { value: "Tighten navbar height" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.queryByTestId("visual-annotator-editor")).toBeNull();

    // Clicking the numbered pin re-opens the editor for that annotation
    const pin = screen.getByTestId("visual-annotator-pin-1");
    fireEvent.click(pin);
    const editInput = (await screen.findByTestId(
      "visual-annotator-note-input",
    )) as HTMLTextAreaElement;
    expect(editInput.value).toBe("Tighten navbar height");
    fireEvent.change(editInput, { target: { value: "Tighten navbar height to 40px" } });
    fireEvent.keyDown(editInput, { key: "Enter" });
    expect(screen.getByTestId("visual-annotator-item-1").textContent).toContain(
      "Tighten navbar height to 40px",
    );

    // Cmd/Ctrl+Enter emits saved annotations when no draft is open
    fireEvent.keyDown(window, { key: "Enter", metaKey: true });
    await waitFor(() => expect(onEmitToPrompt).toHaveBeenCalledTimes(1));
  });

  it("ignores stale async inspectPoint click results after Escape closes or cancels the lookup", async () => {
    let resolveClick!: (value: ElementAnnotationTarget | null) => void;
    const inspectPoint = vi.fn(
      () =>
        new Promise<ElementAnnotationTarget | null>((resolve) => {
          resolveClick = resolve;
        }),
    );
    const onClose = vi.fn();

    render(
      <VisualAnnotatorOverlay
        active
        inspectPoint={inspectPoint}
        onEmitToPrompt={vi.fn()}
        onClose={onClose}
      />,
    );

    const stage = screen.getByTestId("visual-annotator-stage");
    fireEvent.click(stage, { clientX: 100, clientY: 80 });
    expect(inspectPoint).toHaveBeenCalledTimes(1);

    // User presses Escape before the async CDP lookup finishes
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Stale lookup resolves afterward — must NOT open the note editor
    resolveClick(SAMPLE_TARGET);
    await Promise.resolve();
    await Promise.resolve();
    expect(screen.queryByTestId("visual-annotator-editor")).toBeNull();
  });

  it("supports live Style Tweaks, Reset, and emits structured CSS diff into the prompt", async () => {
    const onReadStyles = vi.fn(async () => ({
      display: "flex",
      padding: "8px",
      margin: "0px",
      gap: "4px",
      fontSize: "14px",
      color: "rgb(0, 0, 0)",
      backgroundColor: "rgb(255, 255, 255)",
    }));
    const onPreviewStyle = vi.fn(async () => undefined);
    const onEmitToPrompt = vi.fn();

    render(
      <VisualAnnotatorOverlay
        active
        pageUrl="https://example.test/ui"
        inspectPoint={() => ({
          ...SAMPLE_TARGET,
          componentName: "Card",
          filePath: "src/Card.tsx",
          lineNumber: 12,
          columnNumber: 3,
          ownerStack: [],
          selector: ".card-box",
          tagName: "div",
          textPreview: "Hello",
          rect: { x: 10, y: 10, width: 100, height: 50 },
        })}
        onReadStyles={onReadStyles}
        onPreviewStyle={onPreviewStyle}
        onEmitToPrompt={onEmitToPrompt}
      />,
    );

    fireEvent.click(screen.getByTestId("visual-annotator-stage"), { clientX: 20, clientY: 20 });
    expect(await screen.findByTestId("visual-annotator-style-tweaks")).toBeTruthy();
    await waitFor(() => expect(onReadStyles).toHaveBeenCalledWith(".card-box"));

    const paddingInput = (await screen.findByTestId("visual-annotator-style-padding")) as HTMLInputElement;
    expect(paddingInput.value).toBe("8px");

    fireEvent.change(paddingInput, { target: { value: "16px" } });
    expect(onPreviewStyle).toHaveBeenCalledWith(".card-box", { padding: "16px" });

    // Reset reverts edited style
    fireEvent.click(screen.getByTestId("visual-annotator-style-reset"));
    expect(onPreviewStyle).toHaveBeenCalledWith(".card-box", { padding: "" });
    expect(paddingInput.value).toBe("8px");

    // Edit again and save without extra note text
    fireEvent.change(paddingInput, { target: { value: "20px" } });
    fireEvent.click(screen.getByTestId("visual-annotator-save"));

    fireEvent.click(screen.getByTestId("visual-annotator-emit"));
    await waitFor(() => expect(onEmitToPrompt).toHaveBeenCalledTimes(1));
    const [promptBlock] = onEmitToPrompt.mock.calls[0];
    expect(promptBlock).toContain(".card-box {");
    expect(promptBlock).toContain("padding: 8px -> 20px;");
  });
});
