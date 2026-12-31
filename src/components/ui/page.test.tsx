// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NeedsYou, Row, Rows, Section, Steps, Toolbar } from "./page";

afterEach(cleanup);

describe("page system", () => {
  it("draws nothing where nothing waits, and shows one over the limit instead of hiding it", () => {
    const { container, rerender } = render(<NeedsYou items={[]} />);
    expect(container.innerHTML).toBe("");
    const items = (count: number) => Array.from({ length: count }, (_, n) => ({ id: String(n), title: `Thing ${n}` }));
    rerender(<NeedsYou items={items(4)} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    rerender(<NeedsYou items={items(6)} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", { name: "Show 3 more" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(6);
  });

  it("opens a row from its title and keeps its other actions apart", () => {
    const open = vi.fn();
    const stop = vi.fn();
    render(<Rows label="Machines"><Row title="Studio" onOpen={open} actions={<button type="button" onClick={stop}>Stop</button>} /></Rows>);
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Studio" }));
    expect(open).toHaveBeenCalledOnce();
  });

  it("folds a section to its heading and keeps what is inside out of reach", () => {
    render(<Section title="Advanced" fold><button type="button">Reset</button></Section>);
    const heading = screen.getByRole("button", { name: "Advanced" });
    expect(heading.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("button", { name: "Reset" })).toBeNull();
    fireEvent.click(heading);
    expect(screen.getByRole("button", { name: "Reset" })).toBeTruthy();
  });

  it("puts the search on the ground that draws its edge under strong contrast", () => {
    render(<Toolbar search="" onSearch={() => {}} />);
    expect(screen.getByRole("searchbox").closest("label")?.className).toContain("tx-search");
  });

  it("clears a search with Escape and takes a filter off from its chip", () => {
    const search = vi.fn();
    const remove = vi.fn();
    render(<Toolbar search="abc" onSearch={search} filters={[{ id: "open", label: "Open", onRemove: remove }]} />);
    fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Escape" });
    expect(search).toHaveBeenCalledWith("");
    fireEvent.click(screen.getByRole("button", { name: "Remove filter: Open" }));
    expect(remove).toHaveBeenCalledOnce();
  });

  it("opens only the step at hand", () => {
    render(<Steps steps={[
      { id: "a", title: "Agent", state: "done", content: <button type="button">One</button> },
      { id: "b", title: "Project", state: "now", content: <button type="button">Two</button> },
      { id: "c", title: "Phone", state: "later", optional: true },
    ]} />);
    expect(screen.queryByRole("button", { name: "One" })).toBeNull();
    expect(screen.getByRole("button", { name: "Two" })).toBeTruthy();
  });
});
