import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MatrixWorkingIndicator } from "./MatrixWorkingIndicator";

type Listener = () => void;
let reduced = false;
const listeners = new Set<Listener>();

function setReduced(value: boolean) {
  reduced = value;
  act(() => listeners.forEach((listener) => listener()));
}

beforeEach(() => {
  reduced = false;
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return query.includes("reduced-motion") && reduced;
    },
    addEventListener: (_: string, listener: Listener) => listeners.add(listener),
    removeEventListener: (_: string, listener: Listener) => listeners.delete(listener),
  }));
});

afterEach(() => {
  cleanup();
  listeners.clear();
  vi.unstubAllGlobals();
});

describe("MatrixWorkingIndicator (PRO-172)", () => {
  it("renders a 3x3 animated grid when motion is allowed and freezes under reduced motion", () => {
    render(<MatrixWorkingIndicator />);
    const grid = screen.getByTestId("matrix-working-indicator");
    expect(grid.getAttribute("data-animated")).toBe("true");
    const cells = grid.querySelectorAll("rect");
    expect(cells).toHaveLength(9);
    expect([...cells].every((cell) => cell.classList.contains("matrix-cell"))).toBe(true);

    setReduced(true);
    expect(grid.getAttribute("data-animated")).toBeNull();
    expect([...grid.querySelectorAll("rect")].some((cell) => cell.classList.contains("matrix-cell"))).toBe(false);

    setReduced(false);
    expect(grid.getAttribute("data-animated")).toBe("true");
  });
});
