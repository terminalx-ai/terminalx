/**
 * Per-workspace split-pane tree state bridging `SplitPaneTree` into
 * `WorkspacePanes` and `SessionView` (PRO-613).
 *
 * Default state is `null` (standard single/two-column `WorkspacePanes` layout),
 * keeping 100% compatibility with existing session & tab views until a user
 * activates multi-pane split mode.
 */
import { useCallback, useSyncExternalStore } from "react";
import {
  createPaneLeaf,
  createPaneTree,
  splitPane,
  type PaneKind,
  type PaneLeafNode,
  type PaneNode,
  type PaneTreeState,
  type SplitDirection,
} from "@/lib/paneTree";

const trees = new Map<string, PaneTreeState>();
const listeners = new Map<string, Set<() => void>>();
let nextPaneCounter = 1;

function emit(workspace: string): void {
  for (const listener of listeners.get(workspace) ?? []) listener();
}

export function createSplitPaneLeaf(
  kind: PaneKind,
  options?: { id?: string; title?: string; payload?: Record<string, unknown> },
): PaneLeafNode {
  const id = options?.id ?? `split-${kind}-${nextPaneCounter++}`;
  return createPaneLeaf(id, kind, {
    title: options?.title ?? defaultPaneTitle(kind),
    payload: options?.payload,
  });
}

export function defaultPaneTitle(kind: PaneKind): string {
  switch (kind) {
    case "chat":
      return "Chat";
    case "terminal":
      return "Terminal";
    case "diff":
      return "Diff";
    case "editor":
      return "Editor";
    case "browser":
      return "Browser";
    case "preview":
      return "Preview";
  }
}

export function getWorkspaceSplitTree(workspace: string): PaneTreeState | null {
  return trees.get(workspace) ?? null;
}

export function setWorkspaceSplitTree(workspace: string, next: PaneTreeState | null): void {
  if (next === null) {
    if (!trees.has(workspace)) return;
    trees.delete(workspace);
  } else {
    trees.set(workspace, next);
  }
  emit(workspace);
}

/**
 * Activate multi-pane split mode (when currently inactive) or split the
 * focused leaf in `direction` with a new `newKind` pane.
 */
export function openWorkspaceSplitPane(
  workspace: string,
  options: {
    initialKind?: PaneKind;
    initialTitle?: string;
    initialPayload?: Record<string, unknown>;
    direction: SplitDirection;
    newKind: PaneKind;
    newTitle?: string;
    newPayload?: Record<string, unknown>;
  },
): PaneTreeState {
  const existing = trees.get(workspace);
  const newLeaf = createSplitPaneLeaf(options.newKind, {
    title: options.newTitle,
    payload: options.newPayload,
  });

  const base =
    existing ??
    createPaneTree(
      createSplitPaneLeaf(options.initialKind ?? "chat", {
        id: "split-root",
        title: options.initialTitle,
        payload: options.initialPayload,
      }),
    );

  const next = splitPane(base, base.focusedPaneId, options.direction, newLeaf);
  trees.set(workspace, next);
  emit(workspace);
  return next;
}

/** Immutably patch a leaf's payload (e.g. binding a newly spawned terminal ID). */
export function updateWorkspaceSplitLeaf(
  workspace: string,
  paneId: string,
  patch: { kind?: PaneKind; title?: string; payload?: Record<string, unknown> },
): void {
  const current = trees.get(workspace);
  if (!current) return;

  let changed = false;
  const mapNode = (node: PaneNode): PaneNode => {
    if (node.type === "leaf") {
      if (node.id !== paneId) return node;
      changed = true;
      return {
        ...node,
        ...(patch.kind !== undefined ? { kind: patch.kind } : {}),
        ...(patch.title !== undefined ? { title: patch.title } : {}),
        ...(patch.payload !== undefined ? { payload: { ...node.payload, ...patch.payload } } : {}),
      };
    }
    const first = mapNode(node.first);
    const second = mapNode(node.second);
    if (first === node.first && second === node.second) return node;
    return { ...node, first, second };
  };

  const nextRoot = mapNode(current.root);
  if (!changed) return;
  trees.set(workspace, { ...current, root: nextRoot });
  emit(workspace);
}

export function subscribeWorkspaceSplitTree(workspace: string, listener: () => void): () => void {
  let set = listeners.get(workspace);
  if (!set) listeners.set(workspace, (set = new Set()));
  set.add(listener);
  return () => {
    const cur = listeners.get(workspace);
    cur?.delete(listener);
    if (!cur?.size) listeners.delete(workspace);
  };
}

export function useWorkspaceSplitTree(workspace: string): PaneTreeState | null {
  const subscribe = useCallback(
    (cb: () => void) => subscribeWorkspaceSplitTree(workspace, cb),
    [workspace],
  );
  return useSyncExternalStore(
    subscribe,
    () => trees.get(workspace) ?? null,
    () => null,
  );
}

/** Test helper to clear all split-pane tree state between unit tests. */
export function resetWorkspaceSplitTreesForTest(): void {
  const keys = [...trees.keys()];
  trees.clear();
  nextPaneCounter = 1;
  for (const key of keys) emit(key);
}
