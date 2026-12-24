import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inHeldOrder, useHeldOrder } from "./heldOrder";

const key = (item: string) => item;
function List({ items }: { items: string[] }) {
  const { ordered, list } = useHeldOrder(items, key);
  return <>{ordered.length > 0 && <ul data-testid="list" {...list}>{ordered.map((item) => <li key={item}><button type="button">{item}</button></li>)}</ul>}<button type="button">outside</button></>;
}
const shown = () => screen.queryAllByRole("listitem").map((item) => item.textContent);
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("a list that keeps its order while it is in use", () => {
  it("puts what it does not know yet last, and drops what is gone", () => {
    expect(inHeldOrder(["d", "c", "a"], ["a", "b", "c"], key)).toEqual(["a", "c", "d"]);
    expect(inHeldOrder(["b", "a"], null, key)).toEqual(["b", "a"]);
  });

  it("holds while the pointer is over it, and starts afresh each time", () => {
    const view = render(<List items={["a", "b"]} />);
    fireEvent.pointerEnter(screen.getByTestId("list"));
    view.rerender(<List items={["c", "b", "a"]} />);
    expect(shown()).toEqual(["a", "b", "c"]);
    fireEvent.pointerLeave(screen.getByTestId("list"));
    expect(shown()).toEqual(["c", "b", "a"]);
    fireEvent.pointerEnter(screen.getByTestId("list"));
    view.rerender(<List items={["a", "b", "c"]} />);
    expect(shown()).toEqual(["c", "b", "a"]);
  });

  it.each([[true, ["a", "b"]], [false, ["b", "a"]]])("holds for focus the keyboard moved (%s), not for a pressed button's", (visible, order) => {
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
      return selector === ":focus-visible" ? visible : matches.call(this, selector);
    });
    const view = render(<List items={["a", "b"]} />);
    fireEvent.focus(screen.getByText("a"));
    view.rerender(<List items={["b", "a"]} />);
    expect(shown()).toEqual(order);
    fireEvent.blur(screen.getByText("a"), { relatedTarget: screen.getByText("b") });
    expect(shown()).toEqual(order);
    fireEvent.blur(screen.getByText("b"), { relatedTarget: screen.getByText("outside") });
    expect(shown()).toEqual(["b", "a"]);
  });

  it("does not stay held by a list that emptied under the pointer", () => {
    const view = render(<List items={["a", "b"]} />);
    fireEvent.pointerEnter(screen.getByTestId("list"));
    view.rerender(<List items={[]} />);
    view.rerender(<List items={["a", "b"]} />);
    view.rerender(<List items={["b", "a"]} />);
    expect(shown()).toEqual(["b", "a"]);
  });
});
