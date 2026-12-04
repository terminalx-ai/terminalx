import { StrictMode, useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  createPaneLeaf,
  createPaneTree,
  findSplitNode,
  splitPane,
  toggleZoomPane,
  type PaneTreeState,
} from "@/lib/paneTree";
import { SplitPaneTree } from "./SplitPaneTree";

afterEach(() => {
  cleanup();
});

function buildThreePaneState(): PaneTreeState {
  let state = createPaneTree(createPaneLeaf("chat-1", "chat", { title: "Chat" }));
  state = splitPane(state, "chat-1", "horizontal", createPaneLeaf("term-1", "terminal", { title: "Terminal" }), {
    splitId: "split-h",
    ratio: 0.5,
  });
  state = splitPane(state, "term-1", "vertical", createPaneLeaf("diff-1", "diff", { title: "Diff" }), {
    splitId: "split-v",
    ratio: 0.5,
  });
  return state;
}

describe("SplitPaneTree", () => {
  it("renders nested mixed-kind panes cleanly under React.StrictMode", () => {
    const state = buildThreePaneState();
    const onChange = vi.fn();

    render(
      <StrictMode>
        <SplitPaneTree
          state={state}
          onChange={onChange}
          renderPane={(leaf, ctx) => (
            <div>
              <span>{`${leaf.kind}:${leaf.title ?? leaf.id}`}</span>
              <button type="button" onClick={ctx.onToggleZoom}>
                {`zoom-${leaf.id}`}
              </button>
              <button type="button" onClick={ctx.onClose}>
                {`close-${leaf.id}`}
              </button>
            </div>
          )}
        />
      </StrictMode>,
    );

    expect(screen.getByText("chat:Chat")).toBeTruthy();
    expect(screen.getByText("terminal:Terminal")).toBeTruthy();
    expect(screen.getByText("diff:Diff")).toBeTruthy();

    const separators = screen.getAllByRole("separator");
    expect(separators).toHaveLength(2);
    expect(separators[0].getAttribute("aria-orientation")).toBe("vertical");
    expect(separators[0].getAttribute("aria-valuenow")).toBe("50");
    expect(separators[1].getAttribute("aria-orientation")).toBe("horizontal");
  });

  it("supports accessible keyboard resizing, Home/End clamping, and Enter reset", () => {
    function Harness() {
      const [state, setState] = useState<PaneTreeState>(() => buildThreePaneState());
      return (
        <SplitPaneTree
          state={state}
          onChange={(next) => {
            if (next) setState(next);
          }}
          renderPane={(leaf) => <div>{leaf.id}</div>}
        />
      );
    }

    render(<Harness />);
    const horizontalHandle = screen.getByRole("separator", { name: "Resize horizontal split" });
    const verticalHandle = screen.getByRole("separator", { name: "Resize vertical split" });

    fireEvent.keyDown(horizontalHandle, { key: "ArrowRight" });
    expect(horizontalHandle.getAttribute("aria-valuenow")).toBe("55");

    fireEvent.keyDown(horizontalHandle, { key: "ArrowLeft", shiftKey: true });
    expect(horizontalHandle.getAttribute("aria-valuenow")).toBe("40");

    fireEvent.keyDown(horizontalHandle, { key: "Home" });
    expect(horizontalHandle.getAttribute("aria-valuenow")).toBe(String(MIN_SPLIT_RATIO * 100));

    fireEvent.keyDown(horizontalHandle, { key: "End" });
    expect(horizontalHandle.getAttribute("aria-valuenow")).toBe(String(MAX_SPLIT_RATIO * 100));

    fireEvent.keyDown(horizontalHandle, { key: "Enter" });
    expect(horizontalHandle.getAttribute("aria-valuenow")).toBe("50");

    fireEvent.keyDown(verticalHandle, { key: "ArrowDown" });
    expect(verticalHandle.getAttribute("aria-valuenow")).toBe("55");
  });

  it("supports pointer drag resizing with ratio clamping", () => {
    const initial = createPaneTree(createPaneLeaf("chat-1", "chat"));
    const splitState = splitPane(initial, "chat-1", "horizontal", createPaneLeaf("term-1", "terminal"), {
      splitId: "split-root",
      ratio: 0.5,
    });
    const updates: PaneTreeState[] = [];

    const { container } = render(
      <SplitPaneTree
        state={splitState}
        onChange={(next) => {
          if (next) updates.push(next);
        }}
        renderPane={(leaf) => <div>{leaf.id}</div>}
      />,
    );

    const splitEl = container.querySelector("[data-split-id='split-root']") as HTMLDivElement;
    vi.spyOn(splitEl, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1000,
      bottom: 600,
      width: 1000,
      height: 600,
      toJSON: () => ({}),
    });

    const handle = screen.getByRole("separator", { name: "Resize horizontal split" });
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 700, clientY: 100 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 980, clientY: 100 });
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 980, clientY: 100 });

    expect(updates.length).toBeGreaterThanOrEqual(2);
    expect(findSplitNode(updates[0].root, "split-root")?.ratio).toBeCloseTo(0.7, 5);
    expect(findSplitNode(updates[updates.length - 1].root, "split-root")?.ratio).toBe(MAX_SPLIT_RATIO);
  });

  it("hides sibling panes while zoomed and restores full tree on unzoom", () => {
    function Harness() {
      const [state, setState] = useState<PaneTreeState>(() =>
        toggleZoomPane(buildThreePaneState(), "term-1"),
      );
      return (
        <SplitPaneTree
          state={state}
          onChange={(next) => {
            if (next) setState(next);
          }}
          renderPane={(leaf, ctx) => (
            <div>
              <span>{`pane-${leaf.id}`}</span>
              <button type="button" onClick={ctx.onToggleZoom}>
                {`toggle-zoom-${leaf.id}`}
              </button>
            </div>
          )}
        />
      );
    }

    render(<Harness />);
    expect(screen.getByText("pane-term-1")).toBeTruthy();
    expect(screen.queryByText("pane-chat-1")).toBeNull();
    expect(screen.queryByText("pane-diff-1")).toBeNull();
    expect(screen.queryAllByRole("separator")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "toggle-zoom-term-1" }));
    expect(screen.getByText("pane-chat-1")).toBeTruthy();
    expect(screen.getByText("pane-term-1")).toBeTruthy();
    expect(screen.getByText("pane-diff-1")).toBeTruthy();
    expect(screen.getAllByRole("separator")).toHaveLength(2);
  });

  it("resets split ratio to 50/50 on divider double-click and shows live ratio pill while dragging", () => {
    function Harness() {
      const [state, setState] = useState<PaneTreeState>(() =>
        splitPane(
          createPaneTree(createPaneLeaf("chat-1", "chat", { title: "Chat" })),
          "chat-1",
          "horizontal",
          createPaneLeaf("term-1", "terminal", { title: "Terminal" }),
          { splitId: "split-root", ratio: 0.7 },
        ),
      );
      return (
        <SplitPaneTree
          state={state}
          onChange={(next) => {
            if (next) setState(next);
          }}
          renderPane={(leaf) => <div>{leaf.id}</div>}
        />
      );
    }

    const { container } = render(<Harness />);
    const splitEl = container.querySelector("[data-split-id='split-root']") as HTMLDivElement;
    vi.spyOn(splitEl, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1000,
      bottom: 600,
      width: 1000,
      height: 600,
      toJSON: () => ({}),
    });

    const handle = screen.getByRole("separator", { name: "Resize horizontal split" });
    expect(handle.getAttribute("aria-valuenow")).toBe("70");

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 600, clientY: 100 });
    expect(screen.getByTestId("split-ratio-pill-split-root").textContent).toBe("60% / 40%");

    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 600, clientY: 100 });
    expect(screen.queryByTestId("split-ratio-pill-split-root")).toBeNull();

    fireEvent.doubleClick(handle);
    expect(handle.getAttribute("aria-valuenow")).toBe("50");
  });

  it("supports pane swapping, zoomed-pane restore banner, and focus transition rim flash", () => {
    function Harness() {
      const [state, setState] = useState<PaneTreeState>(() => buildThreePaneState());
      return (
        <SplitPaneTree
          state={state}
          onChange={(next) => {
            if (next) setState(next);
          }}
          renderPane={(leaf, ctx) => (
            <div>
              <span>{`body-${leaf.id}`}</span>
              <button type="button" onClick={ctx.onSwapNext}>
                {`swap-${leaf.id}`}
              </button>
              <button type="button" onClick={ctx.onToggleZoom}>
                {`zoom-${leaf.id}`}
              </button>
            </div>
          )}
        />
      );
    }

    const { container } = render(<Harness />);
    const paneOrder = () =>
      [...container.querySelectorAll("[data-pane-id]")].map((el) => el.getAttribute("data-pane-id"));

    expect(paneOrder()).toEqual(["chat-1", "term-1", "diff-1"]);

    // Focus transition onto chat-1 triggers the calm rim flash overlay.
    const chatPane = container.querySelector("[data-pane-id='chat-1']")!;
    fireEvent.mouseDown(chatPane);
    expect(chatPane.getAttribute("data-pane-focused")).toBe("true");
    expect(chatPane.querySelector("[data-pane-focus-flash='true']")).toBeTruthy();

    // Swap chat-1 with next leaf (term-1).
    fireEvent.click(screen.getByRole("button", { name: "swap-chat-1" }));
    expect(paneOrder()).toEqual(["term-1", "chat-1", "diff-1"]);

    // Zoom chat-1 -> zoomed banner reports 2 hidden panes and restores full layout on click.
    fireEvent.click(screen.getByRole("button", { name: "zoom-chat-1" }));
    const banner = screen.getByTestId("split-pane-zoom-banner");
    expect(banner.textContent).toContain("Chat");
    expect(banner.textContent).toContain("2 panes hidden");

    fireEvent.click(screen.getByTestId("split-pane-zoom-restore"));
    expect(screen.queryByTestId("split-pane-zoom-banner")).toBeNull();
    expect(paneOrder()).toEqual(["term-1", "chat-1", "diff-1"]);
  });
});
