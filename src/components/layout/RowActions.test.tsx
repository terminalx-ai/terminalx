import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RowActions, actionRow, yieldsToRowActions } from "./RowActions";

afterEach(cleanup);

describe("RowActions zero-layout-shift overlay", () => {
  it("keeps pointer-events-none on the scrim container unconditionally and delegates pointer-events-auto to child controls on hover/focus/open", () => {
    const { container } = render(
      <div className={actionRow}>
        <button type="button" data-row-trigger>
          Session row
        </button>
        <RowActions>
          <button type="button">Archive</button>
          <button type="button">Menu</button>
        </RowActions>
      </div>,
    );

    const actions = container.querySelector("[data-row-actions]") as HTMLElement;
    expect(actions).toBeTruthy();
    expect(actions.className).toContain("pointer-events-none");
    expect(actions.className).toContain("absolute");
    expect(actions.className).toContain("inset-y-0.5");
    expect(actions.className).toContain("invisible");
    expect(actions.className).toContain("group-hover/row:[&>*]:pointer-events-auto");
    expect(actions.className).toContain("group-focus-within/row:[&>*]:pointer-events-auto");
    expect(actions.className).not.toContain("group-hover/row:pointer-events-auto");
    expect(screen.getByRole("button", { name: "Archive" })).toBeTruthy();
  });

  it("forces visible interactive children when controlled menu is open and reserves trailing chevron inset", () => {
    const { container } = render(
      <div className={actionRow}>
        <RowActions open trailingInset="chevron">
          <button type="button">Project menu</button>
        </RowActions>
      </div>,
    );

    const actions = container.querySelector("[data-row-actions]") as HTMLElement;
    expect(actions.className).toContain("right-6");
    expect(actions.className).toContain("visible");
    expect(actions.className).toContain("opacity-100");
    expect(actions.className).toContain("[&>*]:pointer-events-auto");
    expect(actions.className).not.toContain("right-1");
  });

  it("keeps persistent toolbars in the accessibility tree without invisible and yields metadata via opacity", () => {
    const { container } = render(
      <div className={actionRow}>
        <span data-row-meta="time" className={yieldsToRowActions}>
          2m
        </span>
        <RowActions persistent>
          <button type="button">Cloud menu</button>
        </RowActions>
      </div>,
    );

    const actions = container.querySelector("[data-row-actions]") as HTMLElement;
    const meta = container.querySelector('[data-row-meta="time"]') as HTMLElement;
    expect(actions.className).not.toContain("invisible");
    expect(meta.className).toContain("group-hover/row:opacity-0");
    expect(meta.className).not.toContain("hidden");
  });
});
