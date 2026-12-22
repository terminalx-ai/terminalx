import { cleanup, fireEvent, render as baseRender, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ExcalidrawPreview } from "./ExcalidrawPreview";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

afterEach(cleanup);

const SAMPLE_DIAGRAM = JSON.stringify({
  type: "excalidraw",
  version: 2,
  appState: { viewBackgroundColor: "#ffffff" },
  elements: [
    {
      id: "r1",
      type: "rectangle",
      x: 10,
      y: 20,
      width: 140,
      height: 60,
      strokeColor: "#1e1e1e",
      backgroundColor: "#a5d8ff",
      fillStyle: "solid",
    },
    {
      id: "t1",
      type: "text",
      x: 20,
      y: 38,
      width: 120,
      height: 24,
      text: "Hello\nWorld",
      fontSize: 16,
      strokeColor: "#1e1e1e",
    },
    {
      id: "a1",
      type: "arrow",
      x: 150,
      y: 50,
      points: [
        [0, 0],
        [80, 0],
      ],
      endArrowhead: "arrow",
      strokeColor: "#1e1e1e",
    },
  ],
});

describe("ExcalidrawPreview", () => {
  it("renders read-only SVG with element count, zoom controls, and background theme toggle", () => {
    render(<ExcalidrawPreview content={SAMPLE_DIAGRAM} title="System Diagram" />);

    expect(screen.getByTestId("excalidraw-preview")).toBeTruthy();
    expect(screen.getByTestId("excalidraw-element-count").textContent).toBe("3 elements");
    expect(screen.getByTestId("excalidraw-zoom-level").textContent).toBe("Fit");

    const svg = screen.getByTestId("excalidraw-svg");
    expect(svg.getAttribute("aria-label")).toBe("System Diagram diagram");
    expect(svg.querySelectorAll("rect").length).toBeGreaterThanOrEqual(1);
    expect(svg.querySelectorAll("tspan").length).toBe(2);

    // Zoom controls & aria-pressed / cursor state
    const fitBtn = screen.getByTestId("excalidraw-zoom-fit");
    const zoom100Btn = screen.getByTestId("excalidraw-zoom-100");
    const viewport = screen.getByTestId("excalidraw-viewport");
    expect(fitBtn.getAttribute("aria-pressed")).toBe("true");
    expect(zoom100Btn.getAttribute("aria-pressed")).toBe("false");
    expect(viewport.className).toContain("cursor-default");

    fireEvent.click(zoom100Btn);
    expect(screen.getByTestId("excalidraw-zoom-level").textContent).toBe("100%");
    expect(fitBtn.getAttribute("aria-pressed")).toBe("false");
    expect(zoom100Btn.getAttribute("aria-pressed")).toBe("true");
    expect(viewport.className).toContain("cursor-grab");

    fireEvent.click(screen.getByTestId("excalidraw-zoom-in"));
    expect(screen.getByTestId("excalidraw-zoom-level").textContent).toBe("125%");
    expect(zoom100Btn.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(screen.getByTestId("excalidraw-zoom-out"));
    expect(screen.getByTestId("excalidraw-zoom-level").textContent).toBe("100%");
    expect(zoom100Btn.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(fitBtn);
    expect(screen.getByTestId("excalidraw-zoom-level").textContent).toBe("Fit");
    expect(fitBtn.getAttribute("aria-pressed")).toBe("true");
    expect(viewport.className).toContain("cursor-default");

    // Theme toggle cycles Canvas -> Light -> Dark -> Canvas
    const themeBtn = screen.getByTestId("excalidraw-theme-toggle");
    expect(themeBtn.textContent).toContain("Canvas");
    fireEvent.click(themeBtn);
    expect(themeBtn.textContent).toContain("Light");
    fireEvent.click(themeBtn);
    expect(themeBtn.textContent).toContain("Dark");
    fireEvent.click(themeBtn);
    expect(themeBtn.textContent).toContain("Canvas");
  });

  it("renders compact thumbnail mode without toolbar chrome", () => {
    render(<ExcalidrawPreview content={SAMPLE_DIAGRAM} title="Thumb" thumbnail />);

    expect(screen.getByTestId("excalidraw-thumbnail")).toBeTruthy();
    expect(screen.getByTestId("excalidraw-svg")).toBeTruthy();
    expect(screen.queryByTestId("excalidraw-toolbar")).toBeNull();
  });

  it("renders clear error fallback for malformed JSON and empty state for empty diagrams", () => {
    const { rerender } = render(<ExcalidrawPreview content="{not valid json" />);
    expect(screen.getByTestId("excalidraw-error").textContent).toContain(
      "Could not render Excalidraw diagram",
    );

    rerender(
      <ExcalidrawPreview
        content={JSON.stringify({ type: "excalidraw", version: 2, elements: [] })}
      />,
    );
    expect(screen.getByTestId("excalidraw-empty").textContent).toContain(
      "Empty Excalidraw diagram",
    );
  });
});
