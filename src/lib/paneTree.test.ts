import { describe, expect, it } from "vitest";
import {
  DEFAULT_SPLIT_RATIO,
  MAX_SPLIT_RATIO,
  MIN_SPLIT_RATIO,
  PANE_KINDS,
  clampSplitRatio,
  closePane,
  computePaneRects,
  countPaneLeaves,
  createPaneLeaf,
  createPaneTree,
  deserializePaneTree,
  findDirectionalNeighbor,
  findPaneLeaf,
  findSplitNode,
  focusInDirection,
  focusPane,
  getPaneLeafIds,
  resizeSplit,
  serializePaneTree,
  splitPane,
  swapPanes,
  toggleZoomPane,
  validatePaneNode,
} from "./paneTree";

describe("paneTree", () => {
  it("supports arbitrary nested splits across all pane kinds and clamps ratios", () => {
    const chat = createPaneLeaf("chat-1", "chat", { title: "Agent Chat" });
    let state = createPaneTree(chat);
    expect(countPaneLeaves(state.root)).toBe(1);
    expect(state.focusedPaneId).toBe("chat-1");

    state = splitPane(
      state,
      "chat-1",
      "horizontal",
      createPaneLeaf("term-1", "terminal", { title: "zsh" }),
      { splitId: "split-root", ratio: 0.6 },
    );
    expect(state.focusedPaneId).toBe("term-1");
    expect(getPaneLeafIds(state.root)).toEqual(["chat-1", "term-1"]);

    state = splitPane(
      state,
      "term-1",
      "vertical",
      createPaneLeaf("diff-1", "diff"),
      { splitId: "split-right", ratio: 0.01 },
    );
    expect(findSplitNode(state.root, "split-right")?.ratio).toBe(MIN_SPLIT_RATIO);

    state = splitPane(
      state,
      "diff-1",
      "horizontal",
      createPaneLeaf("editor-1", "editor"),
      { splitId: "split-bottom", position: "before", ratio: 0.99 },
    );
    expect(findSplitNode(state.root, "split-bottom")?.ratio).toBe(MAX_SPLIT_RATIO);

    state = splitPane(state, "chat-1", "vertical", createPaneLeaf("browser-1", "browser"), {
      splitId: "split-left",
    });
    state = splitPane(state, "browser-1", "horizontal", createPaneLeaf("preview-1", "preview"), {
      splitId: "split-preview",
    });

    expect(countPaneLeaves(state.root)).toBe(6);
    const kinds = new Set(getPaneLeafIds(state.root).map((id) => findPaneLeaf(state.root, id)?.kind));
    expect(kinds).toEqual(new Set(PANE_KINDS));

    // Rejects duplicate leaf IDs without mutating tree.
    const dup = splitPane(state, "chat-1", "horizontal", createPaneLeaf("term-1", "terminal"));
    expect(dup).toBe(state);
  });

  it("clamps resize ratios and ignores non-finite values", () => {
    expect(clampSplitRatio(Number.NaN)).toBe(DEFAULT_SPLIT_RATIO);
    expect(clampSplitRatio(Number.POSITIVE_INFINITY)).toBe(DEFAULT_SPLIT_RATIO);
    expect(clampSplitRatio(-5)).toBe(MIN_SPLIT_RATIO);
    expect(clampSplitRatio(2)).toBe(MAX_SPLIT_RATIO);

    let state = createPaneTree(createPaneLeaf("a", "chat"));
    state = splitPane(state, "a", "horizontal", createPaneLeaf("b", "terminal"), {
      splitId: "s1",
    });

    const resized = resizeSplit(state, "s1", 0.02);
    expect(findSplitNode(resized.root, "s1")?.ratio).toBe(MIN_SPLIT_RATIO);

    const resizedCustom = resizeSplit(state, "s1", 0.95, { minRatio: 0.2, maxRatio: 0.8 });
    expect(findSplitNode(resizedCustom.root, "s1")?.ratio).toBe(0.8);
  });

  it("navigates focus directionally across 2x2 and L-shaped nested grids", () => {
    // Layout:
    // +-------+-------+
    // |  tl   |  tr   |
    // +-------+-------+
    // |  bl   |  br   |
    // +-------+-------+
    let state = createPaneTree(createPaneLeaf("tl", "chat"));
    state = splitPane(state, "tl", "horizontal", createPaneLeaf("tr", "editor"), {
      splitId: "s-root",
      ratio: 0.5,
    });
    state = splitPane(state, "tl", "vertical", createPaneLeaf("bl", "terminal"), {
      splitId: "s-left",
      ratio: 0.5,
    });
    state = splitPane(state, "tr", "vertical", createPaneLeaf("br", "diff"), {
      splitId: "s-right",
      ratio: 0.5,
    });

    const rects = computePaneRects(state.root);
    expect(rects).toHaveLength(4);
    expect(findDirectionalNeighbor(state.root, "tl", "right")).toBe("tr");
    expect(findDirectionalNeighbor(state.root, "tl", "down")).toBe("bl");
    expect(findDirectionalNeighbor(state.root, "tl", "left")).toBeNull();
    expect(findDirectionalNeighbor(state.root, "tl", "up")).toBeNull();

    state = focusPane(state, "tl");
    state = focusInDirection(state, "right");
    expect(state.focusedPaneId).toBe("tr");
    state = focusInDirection(state, "down");
    expect(state.focusedPaneId).toBe("br");
    state = focusInDirection(state, "left");
    expect(state.focusedPaneId).toBe("bl");
    state = focusInDirection(state, "up");
    expect(state.focusedPaneId).toBe("tl");
  });

  it("swaps panes, toggles zoom, and promotes sibling on close", () => {
    let state = createPaneTree(createPaneLeaf("a", "chat"));
    // Zooming a single pane keeps zoomedPaneId null.
    expect(toggleZoomPane(state).zoomedPaneId).toBeNull();

    state = splitPane(state, "a", "horizontal", createPaneLeaf("b", "terminal"), {
      splitId: "s1",
      ratio: 0.35,
    });
    state = splitPane(state, "b", "vertical", createPaneLeaf("c", "diff"), {
      splitId: "s2",
      ratio: 0.65,
    });

    // Swap a <-> c preserves split structure & ratios.
    const swapped = swapPanes(state, "a", "c");
    expect(getPaneLeafIds(swapped.root)).toEqual(["c", "b", "a"]);
    expect(findSplitNode(swapped.root, "s1")?.ratio).toBe(0.35);
    expect(findSplitNode(swapped.root, "s2")?.ratio).toBe(0.65);

    // Toggle zoom on and off.
    const zoomed = toggleZoomPane(swapped, "b");
    expect(zoomed.zoomedPaneId).toBe("b");
    expect(zoomed.focusedPaneId).toBe("b");
    // Focusing another pane exits zoom.
    expect(focusPane(zoomed, "a").zoomedPaneId).toBeNull();
    // Toggling zoom on the same pane unzooms.
    expect(toggleZoomPane(zoomed, "b").zoomedPaneId).toBeNull();

    // Closing a focused pane promotes its sibling and moves focus to sibling.
    const afterCloseB = closePane(zoomed, "b");
    expect(afterCloseB).not.toBeNull();
    expect(afterCloseB!.zoomedPaneId).toBeNull();
    expect(afterCloseB!.focusedPaneId).toBe("a");
    expect(getPaneLeafIds(afterCloseB!.root)).toEqual(["c", "a"]);
    expect(findSplitNode(afterCloseB!.root, "s2")).toBeNull();

    // Closing down to the last leaf returns null when that last leaf closes.
    const oneLeft = closePane(afterCloseB!, "c");
    expect(oneLeft).not.toBeNull();
    expect(oneLeft!.root.type).toBe("leaf");
    expect(closePane(oneLeft!, "a")).toBeNull();
  });

  it("serializes, deserializes, and rejects malformed layouts", () => {
    let state = createPaneTree(createPaneLeaf("chat-1", "chat", { title: "Main", payload: { sessionId: "s1" } }));
    state = splitPane(state, "chat-1", "horizontal", createPaneLeaf("term-1", "terminal"), {
      splitId: "s1",
      ratio: 0.42,
    });
    state = toggleZoomPane(state, "term-1");

    const raw = serializePaneTree(state);
    const restored = deserializePaneTree(raw);
    expect(restored).toEqual(state);

    // Rejects invalid JSON, wrong schema version, unknown pane kind, duplicate IDs, non-finite ratios.
    expect(deserializePaneTree("not json")).toBeNull();
    expect(deserializePaneTree(JSON.stringify({ version: 99, root: state.root }))).toBeNull();
    expect(
      validatePaneNode({ type: "leaf", id: "x", kind: "unknown-kind" }),
    ).toBeNull();
    expect(
      validatePaneNode({
        type: "split",
        id: "s1",
        direction: "horizontal",
        ratio: 0.5,
        first: { type: "leaf", id: "dup", kind: "chat" },
        second: { type: "leaf", id: "dup", kind: "terminal" },
      }),
    ).toBeNull();
    expect(
      validatePaneNode({
        type: "split",
        id: "s1",
        direction: "horizontal",
        ratio: null,
        first: { type: "leaf", id: "a", kind: "chat" },
        second: { type: "leaf", id: "b", kind: "terminal" },
      }),
    ).toBeNull();

    // Stale focusedPaneId falls back safely to first leaf, and stale zoomedPaneId clears.
    const repaired = deserializePaneTree(
      JSON.stringify({
        version: 1,
        root: state.root,
        focusedPaneId: "missing-pane",
        zoomedPaneId: "missing-zoom",
      }),
    );
    expect(repaired?.focusedPaneId).toBe("chat-1");
    expect(repaired?.zoomedPaneId).toBeNull();
  });
});
