import { act, cleanup, fireEvent, render as baseRender, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createInlineDiffCommentStore,
  createReviewedFilesStore,
  REVIEWED_FILES_STORAGE_PREFIX,
  type CombinedDiffFileInput,
} from "@/lib/diffReview";
import { VIEWED_KEY } from "@/lib/viewedChanges";
import type { ChangedFile } from "@/types/session";
import { CombinedDiffView } from "./CombinedDiffView";
import { COMBINED_LINE_CHUNK, CombinedDiffWindow } from "./CombinedDiffWindow";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

const observations = new Map<Element, IntersectionObserverCallback>();
class Observer {
  constructor(private callback: IntersectionObserverCallback) {}
  observe(element: Element) { observations.set(element, this.callback); }
  disconnect() { for (const [element, cb] of observations) if (cb === this.callback) observations.delete(element); }
  unobserve(element: Element) { observations.delete(element); }
}
function intersect(element: Element, near: boolean) {
  const callback = observations.get(element);
  expect(callback).toBeDefined();
  act(() => callback!([{ target: element, isIntersecting: near } as IntersectionObserverEntry], {} as IntersectionObserver));
}

beforeEach(() => {
  observations.clear();
  vi.stubGlobal("IntersectionObserver", Observer);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const added = (path: string, lines: number): CombinedDiffFileInput => ({
  path, status: "added", before: "", after: Array.from({ length: lines }, (_, i) => `${path} line ${i + 1}`).join("\n") + "\n",
});
const stores = () => ({ reviewedStore: createReviewedFilesStore(`perf-${Math.random()}`), commentStore: createInlineDiffCommentStore() });

describe("Combined review viewport bounds", () => {
  it("mounts only nearby files, jumps to the last file and keeps search usable", async () => {
    const files = Array.from({ length: 100 }, (_, i) => added(`${i}.ts`, 25));
    const state = stores();
    const { container, rerender } = render(<CombinedDiffView workspaceKey="perf-files" files={files} showAgentEditsRail {...state} />);
    expect(container.querySelectorAll("[data-diff-line-type]")).toHaveLength(25);
    const last = container.querySelector('[data-combined-window="file:99.ts"]')!;
    const scroll = vi.fn();
    Object.defineProperty(last, "scrollIntoView", { configurable: true, value: scroll });
    fireEvent.click(screen.getByTestId("agent-edit-item-99.ts"));
    expect(scroll).toHaveBeenCalled();
    expect(screen.getByTestId("unified-diff-99.ts")).toBeTruthy();
    expect(screen.queryByTestId("unified-diff-0.ts")).toBeNull();
    expect(container.querySelectorAll("[data-diff-line-type]")).toHaveLength(25);

    const adjacent = container.querySelector('[data-combined-window="file:98.ts"]')!;
    intersect(adjacent, true);
    expect(container.querySelectorAll("[data-diff-line-type]")).toHaveLength(50);
    intersect(adjacent, false);
    expect(container.querySelectorAll("[data-diff-line-type]")).toHaveLength(25);
    rerender(<CombinedDiffView workspaceKey="perf-files" files={files} searchQuery="57.ts" {...state} />);
    await waitFor(() => expect(screen.getByTestId("unified-diff-57.ts")).toBeTruthy());
    expect(container.querySelectorAll("[data-diff-line-type]")).toHaveLength(25);
  });

  it("windows one huge hunk in unified and split modes and recycles hidden rows", () => {
    const files = [added("huge.ts", 4000)];
    const { container } = render(<CombinedDiffView workspaceKey="perf-hunk" files={files} {...stores()} />);
    expect(container.querySelectorAll("[data-diff-line-type]")).toHaveLength(COMBINED_LINE_CHUNK);
    const chunks = [...container.querySelectorAll("[data-combined-window]")].filter((el) => !el.getAttribute("data-combined-window")!.startsWith("file:"));
    intersect(chunks[0], false);
    expect(container.querySelectorAll("[data-diff-line-type]")).toHaveLength(0);
    intersect(chunks.at(-1)!, true);
    expect(container.querySelectorAll("[data-diff-line-type]")).toHaveLength(COMBINED_LINE_CHUNK);
    expect(screen.getByText("huge.ts line 4000")).toBeTruthy();
    fireEvent.pointerDown(screen.getByTestId("combined-view-options"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Side by side" }));
    expect(container.querySelectorAll('[data-split-side="new"]')).toHaveLength(COMBINED_LINE_CHUNK);
    expect(container.querySelectorAll('[data-split-side="old"]')).toHaveLength(COMBINED_LINE_CHUNK);
  });

  it("keeps a comment draft mounted while its selected chunk leaves the viewport", () => {
    const { container } = render(<CombinedDiffView workspaceKey="perf-comment" files={[added("comment.ts", 1000)]} {...stores()} />);
    const gutter = screen.getByRole("button", { name: "Comment on comment.ts line 1 (new)" });
    fireEvent.mouseDown(gutter, { button: 0 });
    fireEvent.mouseUp(gutter);
    const draft = screen.getByRole("textbox", { name: "Review comment for comment.ts L1" });
    fireEvent.change(draft, { target: { value: "Keep this draft" } });
    const chunk = container.querySelector("[data-diff-line-type]")!.closest("[data-combined-window]")!;
    intersect(chunk, false);
    expect(screen.getByDisplayValue("Keep this draft")).toBe(draft);
    fireEvent.click(screen.getByRole("button", { name: "Add comment" }));
    intersect(chunk, true);
    expect(screen.getByText("Keep this draft")).toBeTruthy();
  });

  it("uses the measured wrapped/comment height when replacing a section", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ height: 387 } as DOMRect);
    const { container } = render(<CombinedDiffWindow enabled initial estimate={20} name="measured">{() => <p>Wrapped content</p>}</CombinedDiffWindow>);
    const wrapper = container.querySelector("[data-combined-window]")!;
    intersect(wrapper, false);
    const placeholder = container.querySelector("[data-combined-placeholder]") as HTMLElement;
    expect(placeholder.style.height).toBe("387px");
    intersect(wrapper, true);
    expect(screen.getByText("Wrapped content")).toBeTruthy();
  });

  it("preserves an existing comment edit after blur and releases it on cancel", async () => {
    const state = stores();
    state.commentStore.addComment({ filePath: "edit.ts", side: "new", startLine: 1, endLine: 1, body: "Saved" });
    const { container } = render(<CombinedDiffView workspaceKey="perf-edit" files={[added("edit.ts", 1000)]} {...state} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit comment" }));
    const draft = screen.getByRole("textbox", { name: "Review comment for edit.ts L1" });
    fireEvent.change(draft, { target: { value: "Unsubmitted edit" } });
    fireEvent.blur(draft, { relatedTarget: document.body });
    const chunk = draft.closest("[data-combined-window]")!;
    intersect(chunk, false);
    expect(screen.getByDisplayValue("Unsubmitted edit")).toBe(draft);
    fireEvent.click(screen.getByRole("button", { name: "Cancel comment" }));
    await waitFor(() => expect(container.querySelectorAll("[data-diff-line-type]")).toHaveLength(0));
    intersect(chunk, true);
    expect(screen.getByText("Saved")).toBeTruthy();
  });

  it("does not recreate ResizeObservers or call getBoundingClientRect across 20 line selections", () => {
    let roConstructions = 0;
    let roDisconnects = 0;
    let gbrCalls = 0;

    class SpyResizeObserver {
      constructor() { roConstructions++; }
      observe() {}
      unobserve() {}
      disconnect() { roDisconnects++; }
    }
    vi.stubGlobal("ResizeObserver", SpyResizeObserver);
    const origGbr = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      gbrCalls++;
      return { ...origGbr.call(this), height: 240 } as DOMRect;
    });

    const files: CombinedDiffFileInput[] = [
      added("src/big-0.ts", 400),
      ...Array.from({ length: 14 }, (_, idx) => added(`src/file-${idx + 1}.ts`, 20)),
    ];

    const { container } = render(<CombinedDiffView workspaceKey="perf-ro-clicks" files={files} {...stores()} />);

    for (const name of ["file:src/big-0.ts", "file:src/file-1.ts", "file:src/file-2.ts", "file:src/file-3.ts", "file:src/file-4.ts"]) {
      const el = container.querySelector(`[data-combined-window="${name}"]`);
      if (el) intersect(el, true);
    }

    // Confirm initial mount bound one ResizeObserver per mounted window without churn.
    expect(roConstructions).toBeGreaterThan(0);
    expect(roDisconnects).toBe(0);

    roConstructions = 0;
    roDisconnects = 0;
    gbrCalls = 0;

    for (let line = 1; line <= 20; line++) {
      // Query directly by aria-label so jsdom's ARIA tree walk does not dominate the test budget.
      const btn = container.querySelector(`button[aria-label="Comment on src/big-0.ts line ${line} (new)"]`);
      expect(btn).toBeTruthy();
      fireEvent.mouseDown(btn!, { button: 0 });
      fireEvent.mouseUp(btn!);
    }

    expect(roConstructions).toBe(0);
    expect(roDisconnects).toBe(0);
    expect(gbrCalls).toBe(0);
  });

  it("keeps ResizeObserver bound across parent re-renders and re-measures height when layoutKey changes", () => {
    let roConstructions = 0;
    let roDisconnects = 0;
    let gbrCalls = 0;
    let mockHeight = 120;

    class SpyResizeObserver {
      constructor() { roConstructions++; }
      observe() {}
      unobserve() {}
      disconnect() { roDisconnects++; }
    }
    vi.stubGlobal("ResizeObserver", SpyResizeObserver);
    const origGbr = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      gbrCalls++;
      return { ...origGbr.call(this), height: mockHeight } as DOMRect;
    });

    function Harness({ tick, layoutKey }: { tick: number; layoutKey: string }) {
      return (
        <div>
          {Array.from({ length: 10 }, (_, i) => (
            <CombinedDiffWindow key={i} enabled initial estimate={100} name={`w-${i}`} layoutKey={`${layoutKey}-${i}`}>
              {() => <p>window {i} tick {tick}</p>}
            </CombinedDiffWindow>
          ))}
        </div>
      );
    }

    const { rerender, container } = baseRender(<Harness tick={0} layoutKey="unified" />);
    expect(roConstructions).toBe(10);
    expect(roDisconnects).toBe(0);
    expect(gbrCalls).toBe(10);

    roConstructions = 0;
    roDisconnects = 0;
    gbrCalls = 0;
    for (let tick = 1; tick <= 20; tick++) {
      rerender(<Harness tick={tick} layoutKey="unified" />);
    }
    expect(roConstructions).toBe(0);
    expect(roDisconnects).toBe(0);
    expect(gbrCalls).toBe(0);

    // Changing layoutKey re-measures without tearing down and recreating the ResizeObserver.
    mockHeight = 260;
    rerender(<Harness tick={21} layoutKey="split" />);
    expect(roConstructions).toBe(0);
    expect(roDisconnects).toBe(0);
    expect(gbrCalls).toBe(10);

    const firstWindow = container.querySelector('[data-combined-window="w-0"]')!;
    intersect(firstWindow, false);
    const placeholder = container.querySelector('[data-combined-placeholder="w-0"]') as HTMLElement;
    expect(placeholder.style.height).toBe("260px");
  });

  it("still re-measures dynamic content height changes when ResizeObserver is unavailable", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    let mockHeight = 140;
    const origGbr = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { ...origGbr.call(this), height: mockHeight } as DOMRect;
    });

    const { rerender, container } = baseRender(
      <CombinedDiffWindow enabled initial estimate={40} name="no-ro">
        {() => <p>initial</p>}
      </CombinedDiffWindow>,
    );
    mockHeight = 310;
    rerender(
      <CombinedDiffWindow enabled initial estimate={40} name="no-ro">
        {() => <p>expanded with inline comment</p>}
      </CombinedDiffWindow>,
    );
    const wrapper = container.querySelector('[data-combined-window="no-ro"]')!;
    intersect(wrapper, false);
    const placeholder = container.querySelector('[data-combined-placeholder="no-ro"]') as HTMLElement;
    expect(placeholder.style.height).toBe("310px");
  });

  it("writes localStorage once instead of N times during bulk mark-all, reset, and viewed sync", () => {
    const fileCount = 60;
    const workspaceKey = `perf-bulk-storage-${Math.random()}`;
    const files: CombinedDiffFileInput[] = Array.from({ length: fileCount }, (_, i) => added(`src/bulk-${i}.ts`, 3));
    const changedFiles: ChangedFile[] = files.map((f, i) => ({
      path: f.path,
      status: "added",
      additions: 3,
      deletions: 0,
      blobHash: `blob-${i}`,
    }));

    // Pre-seed half of the files as viewed in localStorage so initial mount syncs 30 files.
    const initialViewed: Record<string, { blobHash: string; viewedAt: number }> = {};
    const now = Date.now();
    for (let i = 0; i < fileCount / 2; i++) {
      initialViewed[JSON.stringify([workspaceKey, changedFiles[i].path])] = {
        blobHash: changedFiles[i].blobHash!,
        viewedAt: now,
      };
    }
    localStorage.setItem(VIEWED_KEY, JSON.stringify(initialViewed));
    window.dispatchEvent(new StorageEvent("storage", { key: VIEWED_KEY }));

    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    render(
      <CombinedDiffView
        workspaceKey={workspaceKey}
        files={files}
        changedFiles={changedFiles}
        commentStore={createInlineDiffCommentStore()}
      />,
    );

    const reviewedKey = `${REVIEWED_FILES_STORAGE_PREFIX}${workspaceKey}`;
    const syncReviewedWrites = setItemSpy.mock.calls.filter(([k]) => k === reviewedKey).length;
    expect(syncReviewedWrites).toBe(1);
    expect(screen.getByText(`30 of ${fileCount} viewed`)).toBeTruthy();

    // Mark all as viewed should write changes-viewed:v1 once instead of 60 times.
    setItemSpy.mockClear();
    fireEvent.pointerDown(screen.getByTestId("combined-view-options"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(screen.getByTestId("combined-mark-all-reviewed"));
    expect(setItemSpy.mock.calls.filter(([k]) => k === VIEWED_KEY)).toHaveLength(1);
    expect(setItemSpy.mock.calls.filter(([k]) => k === reviewedKey)).toHaveLength(1);
    expect(screen.getByText(`${fileCount} of ${fileCount} viewed`)).toBeTruthy();

    // Reset all viewed marks should also write changes-viewed:v1 once instead of 60 times.
    setItemSpy.mockClear();
    fireEvent.pointerDown(screen.getByTestId("combined-view-options"), { button: 0, ctrlKey: false, pointerType: "mouse" });
    fireEvent.click(screen.getByTestId("combined-reset-reviewed"));
    expect(setItemSpy.mock.calls.filter(([k]) => k === VIEWED_KEY)).toHaveLength(1);
    expect(setItemSpy.mock.calls.filter(([k]) => k === reviewedKey)).toHaveLength(1);
    expect(screen.getByText(`0 of ${fileCount} viewed`)).toBeTruthy();
  });
});
