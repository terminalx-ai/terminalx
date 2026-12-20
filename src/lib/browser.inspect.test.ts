import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/core")>()),
  invoke,
}));

import { inspectElementAtPagePoint } from "./browser";

describe("inspectElementAtPagePoint", () => {
  beforeEach(() => {
    invoke.mockReset();
  });

  it("invokes browser_inspect_element and normalizes React Fiber + ARIA metadata", async () => {
    invoke.mockResolvedValueOnce({
      componentName: "CheckoutButton",
      source: {
        fileName: "src/components/CheckoutButton.tsx",
        lineNumber: 42,
        columnNumber: 8,
      },
      ownerStack: [
        { name: "CheckoutButton", source: { fileName: "src/components/CheckoutButton.tsx", lineNumber: 42 } },
        { name: "CheckoutPage", source: { fileName: "src/pages/CheckoutPage.tsx", lineNumber: 18 } },
        { name: "App", source: { fileName: "src/App.tsx", lineNumber: 9 } },
      ],
      selector: '[data-testid="pay-now"]',
      tagName: "button",
      ariaRole: "button",
      ariaName: "Pay now",
      textPreview: "Pay now",
      rect: { x: 120, y: 240, width: 140, height: 40 },
    });

    const result = await inspectElementAtPagePoint("page-1", 150, 250, {
      stripPathPrefix: "/Users/dev/repo",
    });

    expect(invoke).toHaveBeenCalledWith("browser_inspect_element", {
      pageId: "page-1",
      x: 150,
      y: 250,
      stripPathPrefix: "/Users/dev/repo",
    });
    expect(result).toEqual({
      componentName: "CheckoutButton",
      source: {
        fileName: "src/components/CheckoutButton.tsx",
        lineNumber: 42,
        columnNumber: 8,
      },
      ownerStack: [
        { name: "CheckoutButton", source: { fileName: "src/components/CheckoutButton.tsx", lineNumber: 42 } },
        { name: "CheckoutPage", source: { fileName: "src/pages/CheckoutPage.tsx", lineNumber: 18 } },
        { name: "App", source: { fileName: "src/App.tsx", lineNumber: 9 } },
      ],
      selector: '[data-testid="pay-now"]',
      tagName: "button",
      ariaRole: "button",
      ariaName: "Pay now",
      textPreview: "Pay now",
      rect: { x: 120, y: 240, width: 140, height: 40 },
    });
  });

  it("supports plain non-React HTML targets cleanly", async () => {
    invoke.mockResolvedValueOnce({
      componentName: null,
      source: null,
      ownerStack: [],
      selector: "nav > a",
      tagName: "a",
      ariaRole: "link",
      ariaName: "Documentation",
      textPreview: "Documentation",
      rect: { x: 12, y: 16, width: 96, height: 24 },
    });

    const result = await inspectElementAtPagePoint("page-2", 30, 20);
    expect(invoke).toHaveBeenCalledWith("browser_inspect_element", {
      pageId: "page-2",
      x: 30,
      y: 20,
      stripPathPrefix: null,
    });
    expect(result).toEqual({
      componentName: null,
      source: null,
      ownerStack: [],
      selector: "nav > a",
      tagName: "a",
      ariaRole: "link",
      ariaName: "Documentation",
      textPreview: "Documentation",
      rect: { x: 12, y: 16, width: 96, height: 24 },
    });
  });

  it("returns null without throwing on invalid coordinates, IPC failures, or malformed responses", async () => {
    expect(await inspectElementAtPagePoint("page-1", Number.NaN, 10)).toBeNull();
    expect(invoke).not.toHaveBeenCalled();

    invoke.mockRejectedValueOnce(new Error("CDP disconnected"));
    expect(await inspectElementAtPagePoint("page-1", 10, 20)).toBeNull();

    invoke.mockResolvedValueOnce({ tagName: "div" }); // missing rect
    expect(await inspectElementAtPagePoint("page-1", 10, 20)).toBeNull();
  });
});
