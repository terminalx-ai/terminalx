import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import PdfSurface from "./PdfSurface";

vi.mock("pdfjs-dist", () => ({
  GlobalWorkerOptions: {},
  getDocument: () => ({
    destroy: async () => {},
    promise: Promise.resolve({
      numPages: 1,
      getPage: async () => ({
        getViewport: ({ scale }: { scale: number }) => ({ width: 240 * scale, height: 320 * scale }),
        render: () => ({ promise: Promise.resolve(), cancel() {} }),
      }),
    }),
  }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("keeps the name of the Actual size button whatever the zoom is, and says the zoom beside it", async () => {
  vi.spyOn(Element.prototype, "clientWidth", "get").mockReturnValue(392);
  render(<TooltipProvider><PdfSurface data="AA==" name="Drawing" /></TooltipProvider>);
  const canvas = await screen.findByRole("img");
  await waitFor(() => expect(canvas.style.width).toBe("360px"));
  const reset = screen.getByRole("button", { name: "Actual size" });
  const zoom = screen.getByLabelText("Zoom level");
  expect(zoom.textContent).toBe("150%");
  fireEvent.click(reset);
  await waitFor(() => expect(canvas.style.width).toBe("240px"));
  expect(zoom.textContent).toBe("100%");
  fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
  await waitFor(() => expect(canvas.style.width).toBe("300px"));
  expect(zoom.textContent).toBe("125%");
  fireEvent.click(screen.getByRole("button", { name: "Fit width" }));
  await waitFor(() => expect(canvas.style.width).toBe("360px"));
  expect(zoom.textContent).toBe("150%");
});
