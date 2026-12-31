// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { setPrefs } from "@/lib/prefs";
import { Fold, FoldBody } from "./Fold";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubReducedMotion(reduce: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduce && query.includes("reduce"), media: query, addEventListener() {}, removeEventListener() {} }));
}

describe("FoldBody", () => {
  it("keeps closed content in the page but out of reach, and animates with the panel motion tokens", () => {
    const { rerender } = render(<FoldBody open={false} testId="fold"><button type="button">Inside</button></FoldBody>);
    const fold = screen.getByTestId("fold");
    expect(fold.getAttribute("aria-hidden")).toBe("true");
    expect(fold.hasAttribute("inert")).toBe(true);
    expect(fold.className).toContain("grid-rows-[0fr]");
    expect(fold.className).toContain("duration-(--duration-panel)");
    expect(fold.className).toContain("ease-(--ease-out-soft)");
    expect(screen.getByText("Inside", { selector: "button" })).toBeTruthy();

    rerender(<FoldBody open testId="fold"><button type="button">Inside</button></FoldBody>);
    expect(fold.getAttribute("aria-hidden")).toBe("false");
    expect(fold.hasAttribute("inert")).toBe(false);
    expect(fold.className).toContain("grid-rows-[1fr]");
    expect(screen.getByRole("button", { name: "Inside" })).toBeTruthy();
  });

  it("snaps without a transition when the system asks for reduced motion", () => {
    stubReducedMotion(true);
    render(<FoldBody open testId="fold">Rows</FoldBody>);
    expect(screen.getByTestId("fold").className).not.toContain("transition");
  });

  it("keeps its motion when the raccoon is hidden, which stills nothing else", () => {
    setPrefs({ animations: false });
    try {
      render(<FoldBody open testId="fold">Rows</FoldBody>);
      expect(screen.getByTestId("fold").className).toContain("transition");
    } finally {
      setPrefs({ animations: true });
    }
  });

  it("mounts lazy content on first open and keeps it so it can fold away", () => {
    const { rerender } = render(<FoldBody open={false} lazy testId="fold"><p>Heavy</p></FoldBody>);
    expect(screen.queryByText("Heavy")).toBeNull();
    rerender(<FoldBody open lazy testId="fold"><p>Heavy</p></FoldBody>);
    expect(screen.getByText("Heavy")).toBeTruthy();
    rerender(<FoldBody open={false} lazy testId="fold"><p>Heavy</p></FoldBody>);
    expect(screen.getByText("Heavy")).toBeTruthy();
    expect(screen.getByTestId("fold").hasAttribute("inert")).toBe(true);
  });

  it("defers evaluating render-function children until first open and preserves transition state on close", () => {
    const factory = vi.fn(() => <p>Deferred rows</p>);
    const { rerender } = render(<FoldBody open={false} testId="fold">{factory}</FoldBody>);
    expect(factory).not.toHaveBeenCalled();
    expect(screen.queryByText("Deferred rows")).toBeNull();

    rerender(<FoldBody open testId="fold">{factory}</FoldBody>);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Deferred rows")).toBeTruthy();
    const fold = screen.getByTestId("fold");
    expect(fold.className).toContain("grid-rows-[1fr]");
    expect(fold.className).toContain("duration-(--duration-panel)");
    expect(fold.className).toContain("ease-(--ease-out-soft)");

    // Once opened, closing keeps the body mounted so the CSS grid transition folds shut smoothly.
    rerender(<FoldBody open={false} testId="fold">{factory}</FoldBody>);
    expect(screen.getByText("Deferred rows")).toBeTruthy();
    expect(fold.className).toContain("grid-rows-[0fr]");
    expect(fold.hasAttribute("inert")).toBe(true);
    expect(fold.getAttribute("aria-hidden")).toBe("true");
  });

  it("puts the inner class on the clipped content box", () => {
    render(<FoldBody open testId="fold" className="px-2 pb-2">Rows</FoldBody>);
    const inner = screen.getByTestId("fold").firstElementChild as HTMLElement;
    expect(inner.className).toContain("min-h-0");
    expect(inner.className).toContain("overflow-hidden");
    expect(inner.className).toContain("px-2 pb-2");
  });
});

describe("Fold", () => {
  it("toggles its titled body through the shared FoldBody", () => {
    render(<Fold label="Details" testId="titled"><span>Body</span></Fold>);
    const toggle = screen.getByRole("button", { name: /Details/ });
    const body = toggle.nextElementSibling as HTMLElement;
    expect(body.hasAttribute("inert")).toBe(true);
    expect(body.className).toContain("duration-(--duration-panel)");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(body.hasAttribute("inert")).toBe(false);
  });

  it("supports lazy render-function children on Fold", () => {
    const factory = vi.fn(() => <span>Lazy body</span>);
    render(<Fold label="More" testId="lazy-titled">{factory}</Fold>);
    expect(factory).not.toHaveBeenCalled();
    expect(screen.queryByText("Lazy body")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /More/ }));
    expect(factory).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Lazy body")).toBeTruthy();
  });
});
