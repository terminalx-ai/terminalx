import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isToastsHovered, setToastsHovered } from "@/lib/toastHover";
import { InNoticeColumn, NoticeColumn } from "./NoticeColumn";

type Box = { left: number; right: number; top: number; bottom: number };
const rect = (box: Box) => ({ ...box, x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top, toJSON: () => box }) as DOMRect;

beforeEach(() => {
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("innerHeight", 900);
  setToastsHovered(false);
});
afterEach(() => {
  cleanup();
  setToastsHovered(false);
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function composer(box: Box) {
  const element = document.createElement("div");
  element.setAttribute("data-composer-box", "");
  element.getBoundingClientRect = () => rect(box);
  document.body.append(element);
  return element;
}

function heldTray(box: Box) {
  const element = document.createElement("div");
  element.setAttribute("data-held-tray", "");
  element.getBoundingClientRect = () => rect(box);
  document.body.append(element);
  return element;
}

const columnOf = (text: string) => screen.getByText(text).closest("[data-notice-column]")?.getAttribute("data-notice-column");

it("anchors the toast stack at the bottom-right and keeps waiting notices in the top slot, even when a composer is present", () => {
  composer({ left: 494, right: 1214, top: 775, bottom: 860 });
  render(<NoticeColumn waiting={<div>Notifications are off</div>}><div>Claude Code finished</div></NoticeColumn>);

  expect(columnOf("Claude Code finished")).toBe("bottom");
  expect(columnOf("Notifications are off")).toBe("top");

  const bottom = screen.getByText("Claude Code finished").closest<HTMLElement>('[data-notice-column="bottom"]')!;
  expect(bottom.className).toContain("bottom-8");
  expect(bottom.className).toContain("right-4");
});

it("uses compact bottom-3 right-3 placement in floating windows", () => {
  render(<NoticeColumn window="floating"><div>Claude Code finished</div></NoticeColumn>);
  const bottom = screen.getByText("Claude Code finished").closest<HTMLElement>('[data-notice-column="bottom"]')!;
  expect(bottom.className).toContain("bottom-3");
  expect(bottom.className).toContain("right-3");
});

it("keeps a single toast unstacked at full scale and opacity", () => {
  render(<NoticeColumn><div role="status">Only toast</div></NoticeColumn>);
  const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;
  const toast = screen.getByRole("status");

  expect(stack.dataset.noticeStackState).toBe("single");
  expect(stack.dataset.noticeCount).toBe("1");
  expect(toast.style.position).toBe("");
  expect(toast.style.transform).toBe("");
  expect(toast.style.opacity).toBe("");
});

it("clubs multiple mixed toasts into a layered deck by default with newest on front", () => {
  render(
    <>
      <NoticeColumn>
        <div role="status">Archive notice 1</div>
        <aside role="status">Merged cleanup notice</aside>
        <div className="contents">
          <div role="status">Machine connected</div>
        </div>
      </NoticeColumn>
      <main>
        <InNoticeColumn>
          <div role="alert">Error toast</div>
        </InNoticeColumn>
      </main>
    </>,
  );

  const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;
  expect(stack.dataset.noticeStackState).toBe("collapsed");
  expect(stack.dataset.noticeCount).toBe("4");
  expect(stack.style.paddingTop).toBe("30px");

  const front = screen.getByRole("alert"); // Error toast (newest / last)
  const behind1 = screen.getByText("Machine connected");
  const behind2 = screen.getByText("Merged cleanup notice");
  const behind3 = screen.getByText("Archive notice 1");

  expect(front.dataset.noticeDepth).toBe("0");
  expect(front.style.position).toBe("relative");
  expect(front.style.transform).toBe("translateY(0px) scale(1)");
  expect(front.style.opacity).toBe("1");
  expect(Number(front.style.zIndex)).toBeGreaterThan(Number(behind1.style.zIndex));

  expect(behind1.dataset.noticeDepth).toBe("1");
  expect(behind1.style.position).toBe("absolute");
  expect(behind1.style.transform).toBe("translateY(-10px) scale(0.95)");

  expect(behind2.dataset.noticeDepth).toBe("2");
  expect(behind2.style.position).toBe("absolute");
  expect(behind2.style.transform).toBe("translateY(-20px) scale(0.9)");

  expect(behind3.dataset.noticeDepth).toBe("3");
  expect(behind3.style.position).toBe("absolute");
  expect(behind3.style.transform).toBe("translateY(-30px) scale(0.85)");
});

it("expands upward into a scrollable list on hover and collapses back on mouse leave", () => {
  render(
    <NoticeColumn>
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} role="status">Toast {i + 1}</div>
      ))}
    </NoticeColumn>,
  );

  const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;
  expect(stack.dataset.noticeStackState).toBe("collapsed");
  expect(stack.dataset.noticeCount).toBe("6");
  // Overflow pill indicates cards tucked behind the 3 visible peeking cards.
  const badge = document.querySelector<HTMLElement>("[data-notice-overflow-badge]");
  expect(badge?.textContent).toBe("+2 more");
  expect(isToastsHovered()).toBe(false);

  // Hovering expands all cards into a vertical scrollable container.
  fireEvent.mouseEnter(stack);
  expect(stack.dataset.noticeStackState).toBe("expanded");
  expect(stack.className).toContain("gap-2");
  expect(stack.className).toContain("max-h-[60dvh]");
  expect(stack.className).toContain("overflow-y-auto");
  expect(stack.className).toContain("scrollbar-thin");
  expect(document.querySelector("[data-notice-overflow-badge]")).toBeNull();
  expect(isToastsHovered()).toBe(true);

  for (const toast of screen.getAllByRole("status")) {
    expect(toast.style.position).toBe("");
    expect(toast.style.transform).toBe("");
    expect(toast.style.opacity).toBe("");
    expect(toast.style.pointerEvents).toBe("");
  }

  // Leaving collapses back to the clubbed deck and resumes timers.
  fireEvent.mouseLeave(stack);
  expect(stack.dataset.noticeStackState).toBe("collapsed");
  expect(stack.className).not.toContain("overflow-y-auto");
  expect(isToastsHovered()).toBe(false);
  expect(screen.getByText("Toast 1").style.position).toBe("absolute");
  expect(screen.getByText("Toast 6").style.position).toBe("relative");
});

it("collapses and resumes timers cleanly after expanding via the +N more overflow badge", () => {
  render(
    <NoticeColumn>
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} role="status">Overflow toast {i + 1}</div>
      ))}
    </NoticeColumn>,
  );

  const hoverRegion = document.querySelector<HTMLElement>("[data-notice-hover-region]")!;
  const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;
  const badge = document.querySelector<HTMLElement>("[data-notice-overflow-badge]")!;
  expect(badge.textContent).toBe("+2 more");
  expect(stack.dataset.noticeStackState).toBe("collapsed");

  // Hovering the +N more badge expands the deck and unmounts the badge itself.
  fireEvent.mouseEnter(badge);
  expect(stack.dataset.noticeStackState).toBe("expanded");
  expect(document.querySelector("[data-notice-overflow-badge]")).toBeNull();
  expect(isToastsHovered()).toBe(true);

  // Leaving the shared hover region always collapses the deck and clears hovered timer pause.
  fireEvent.mouseLeave(hoverRegion);
  expect(stack.dataset.noticeStackState).toBe("collapsed");
  expect(document.querySelector<HTMLElement>("[data-notice-overflow-badge]")?.textContent).toBe("+2 more");
  expect(isToastsHovered()).toBe(false);
});

it("expands on keyboard focus-within and collapses when focus leaves the stack", () => {
  render(
    <NoticeColumn>
      <div role="status"><button type="button">First action</button></div>
      <div role="status"><button type="button">Second action</button></div>
    </NoticeColumn>,
  );

  const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;
  const secondButton = screen.getByRole("button", { name: "Second action" });
  expect(stack.dataset.noticeStackState).toBe("collapsed");

  fireEvent.focus(secondButton);
  expect(stack.dataset.noticeStackState).toBe("expanded");
  expect(isToastsHovered()).toBe(true);

  fireEvent.blur(secondButton, { relatedTarget: document.body });
  expect(stack.dataset.noticeStackState).toBe("collapsed");
  expect(isToastsHovered()).toBe(false);
});

it("pauses auto-dismiss timers while hovered and resumes them after un-hover", async () => {
  vi.useFakeTimers();
  const { ARCHIVE_UNDO_MS, offerArchiveUndo, dismissArchiveNotice, getArchiveNotices } = await import("@/lib/archiveNotices");
  const { upsertSession } = await import("@/lib/sessions");
  const { ArchiveNotices } = await import("./ArchiveNotices");

  upsertSession({
    id: "hover-pause-s1",
    projectPath: "/repos/lab",
    cwd: "/repos/lab",
    title: "Hover pause session",
    created: "",
    modified: "",
    pinned: false,
    archived: true,
    worktreeRemoved: false,
    tabs: [],
  });

  try {
    render(
      <NoticeColumn>
        <ArchiveNotices />
      </NoticeColumn>,
    );

    act(() => {
      offerArchiveUndo({
        id: "hover-pause-s1",
        projectPath: "/repos/lab",
        cwd: "/repos/lab",
        title: "Hover pause session",
        created: "",
        modified: "",
        pinned: false,
        archived: true,
        worktreeRemoved: false,
        tabs: [],
      });
    });

    const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;
    expect(screen.getByTestId("archive-notice")).toBeTruthy();

    // Advance partway, then hover to pause.
    act(() => { vi.advanceTimersByTime(ARCHIVE_UNDO_MS - 3000); });
    expect(screen.getByTestId("archive-notice")).toBeTruthy();

    fireEvent.mouseEnter(stack);
    expect(isToastsHovered()).toBe(true);

    // Even well past the full timeout, the notice stays while hovered.
    act(() => { vi.advanceTimersByTime(ARCHIVE_UNDO_MS * 3); });
    expect(screen.getByTestId("archive-notice")).toBeTruthy();

    // Un-hover resumes with the remaining 3 seconds.
    fireEvent.mouseLeave(stack);
    expect(isToastsHovered()).toBe(false);

    act(() => { vi.advanceTimersByTime(2999); });
    expect(screen.getByTestId("archive-notice")).toBeTruthy();

    act(() => { vi.advanceTimersByTime(1); });
    expect(screen.queryByTestId("archive-notice")).toBeNull();
  } finally {
    for (const notice of getArchiveNotices()) dismissArchiveNotice(notice.id);
    vi.useRealTimers();
  }
});

it("takes a notice raised deep in a page in with the toasts, after them", async () => {
  render(<>
    <NoticeColumn><div>Claude Code finished</div></NoticeColumn>
    <main><InNoticeColumn><div role="alert">Can't save settings</div></InNoticeColumn></main>
  </>);
  const stack = screen.getByText("Claude Code finished").parentElement!;
  await waitFor(() => expect(stack.lastElementChild).toBe(screen.getByRole("alert")));
});

it("takes the bottom corner on its own when the page has no notice column", () => {
  render(<InNoticeColumn><div role="alert">Can't save settings</div></InNoticeColumn>);
  const own = screen.getByRole("alert").parentElement!;
  expect(own.className).toContain("bottom-8");
  expect(own.className).toContain("right-4");
  expect(own.className).toContain("w-[380px]");
  expect(own.className).not.toContain("w-[26rem]");
});

it("lifts error toasts clear of both an overlapping composer and the held follow-ups tray above it", () => {
  composer({ left: 483, right: 1215, top: 756, bottom: 850 });
  heldTray({ left: 483, right: 1215, top: 574, bottom: 740 });
  render(
    <NoticeColumn>
      <div role="alert" data-error-toast="">Couldn't reorder held messages</div>
      <div role="alert" data-error-toast="">Couldn't resume the held messages</div>
    </NoticeColumn>,
  );

  const bottom = document.querySelector<HTMLElement>('[data-notice-column="bottom"]')!;
  // Clears heldTray.top (574) by 12px clearance -> bottom edge at y=562 -> bottom=900-562=338px.
  expect(bottom.dataset.noticeLifted).toBe("true");
  expect(bottom.style.bottom).toBe("338px");
  expect(bottom.style.maxHeight).toBe("546px");
});

it("keeps error toasts at the default bottom-right anchor when the composer does not intersect that corner", () => {
  // Right panel open: composer ends left of the 380px bottom-right column (1440 - 16 - 380 = 1044).
  composer({ left: 280, right: 980, top: 756, bottom: 850 });
  render(
    <NoticeColumn>
      <div role="alert" data-error-toast="">Couldn't switch branch</div>
    </NoticeColumn>,
  );

  const bottom = document.querySelector<HTMLElement>('[data-notice-column="bottom"]')!;
  expect(bottom.dataset.noticeLifted).toBeUndefined();
  expect(bottom.style.bottom).toBe("");
});

it("clamps lifted clearance inside short viewports so error toasts never clip off the top edge", () => {
  vi.stubGlobal("innerWidth", 760);
  vi.stubGlobal("innerHeight", 480);
  composer({ left: 120, right: 700, top: 360, bottom: 450 });
  heldTray({ left: 120, right: 700, top: 60, bottom: 350 });
  render(
    <NoticeColumn>
      <div role="alert" data-error-toast="">Couldn't resume the held messages</div>
    </NoticeColumn>,
  );

  const bottom = document.querySelector<HTMLElement>('[data-notice-column="bottom"]')!;
  expect(bottom.dataset.noticeLifted).toBe("true");
  // Clamped so bottom edge stays at least TOP_SAFE_MARGIN (16) + MIN_STACK (72) = 88px from top -> bottom <= 392px.
  expect(Number.parseInt(bottom.style.bottom, 10)).toBeLessThanOrEqual(392);
  expect(Number.parseInt(bottom.style.maxHeight, 10)).toBeGreaterThanOrEqual(72);
});

it("ignores hidden inactive-tab held trays so plain status toasts keep the bottom-right anchor", () => {
  composer({ left: 483, right: 1215, top: 756, bottom: 850 });
  // Inactive tab keeps its held tray mounted with display:none -> 0x0 bounding rect.
  heldTray({ left: 0, right: 0, top: 0, bottom: 0 });
  render(
    <NoticeColumn>
      <div role="status">Claude Code finished</div>
    </NoticeColumn>,
  );

  const bottom = document.querySelector<HTMLElement>('[data-notice-column="bottom"]')!;
  expect(bottom.dataset.noticeLifted).toBeUndefined();
  expect(bottom.style.bottom).toBe("");
});

it("re-measures when an enclosing panel container resizes and translates a fixed-width composer under the toast corner", () => {
  const observed = new Map<Element, ResizeObserverCallback>();
  class MockResizeObserver {
    private readonly cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) { this.cb = cb; }
    observe(target: Element) { observed.set(target, this.cb); }
    unobserve(target: Element) { observed.delete(target); }
    disconnect() {
      for (const [el, fn] of observed) if (fn === this.cb) observed.delete(el);
    }
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());

  const main = document.createElement("main");
  const panel = document.createElement("div");
  panel.setAttribute("role", "tabpanel");
  const boxEl = document.createElement("div");
  boxEl.setAttribute("data-composer-box", "");
  // Right panel initially open: fixed 732px composer sits left of the 1044..1424 toast zone.
  let boxRect = { left: 264, right: 996, top: 756, bottom: 850 };
  boxEl.getBoundingClientRect = () => rect(boxRect);
  panel.append(boxEl);
  main.append(panel);
  document.body.append(main);

  render(
    <NoticeColumn>
      <div role="alert" data-error-toast="">Couldn't send message</div>
    </NoticeColumn>,
  );

  const bottom = document.querySelector<HTMLElement>('[data-notice-column="bottom"]')!;
  expect(bottom.dataset.noticeLifted).toBeUndefined();
  expect(observed.has(panel)).toBe(true);
  expect(observed.has(main)).toBe(true);

  // Right panel closes: composer keeps exact 732px width and height, but shifts right into the toast zone.
  boxRect = { left: 474, right: 1206, top: 756, bottom: 850 };
  act(() => {
    observed.get(panel)?.([], {} as ResizeObserver);
  });

  expect(bottom.dataset.noticeLifted).toBe("true");
  // Clears composer.top (756) by 12px -> bottom edge at y=744 -> bottom = 900 - 744 = 156px.
  expect(bottom.style.bottom).toBe("156px");
});

it("lifts an expanded scrollable error stack clear of a tall held tray and preserves the 60dvh cap", () => {
  composer({ left: 483, right: 1215, top: 756, bottom: 850 });
  const tray = heldTray({ left: 483, right: 1215, top: 400, bottom: 740 });
  render(
    <NoticeColumn>
      {Array.from({ length: 5 }, (_, i) => (
        <div key={i} role="alert" data-error-toast="">Error {i + 1}</div>
      ))}
    </NoticeColumn>,
  );

  const bottom = document.querySelector<HTMLElement>('[data-notice-column="bottom"]')!;
  const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;
  // Simulate a tall expanded stack (540px rendered, 620px scrollHeight) before clamping.
  stack.getBoundingClientRect = () => rect({ left: 1044, right: 1424, top: 200, bottom: 740 });
  Object.defineProperty(stack, "scrollHeight", { value: 620, configurable: true });

  fireEvent.mouseEnter(stack);
  expect(stack.dataset.noticeStackState).toBe("expanded");
  // Must stay clear of heldTray.top (400) by 12px -> bottom edge at 388 -> bottom = 900 - 388 = 512px, maxHeight = 372px.
  expect(bottom.dataset.noticeLifted).toBe("true");
  expect(bottom.style.bottom).toBe("512px");
  expect(bottom.style.maxHeight).toBe("372px");
  expect(stack.style.maxHeight).toBe("min(60dvh, 372px)");

  // Without a held tray (only composer at top=756), maxHeight still respects the 60dvh ceiling.
  tray.getBoundingClientRect = () => rect({ left: 0, right: 0, top: 0, bottom: 0 });
  fireEvent(window, new Event("resize"));
  return waitFor(() => {
    expect(bottom.style.bottom).toBe("156px");
    expect(stack.style.maxHeight).toBe("min(60dvh, 728px)");
  });
});

it("keeps collapsed +N more stacks stable without ratcheting or negative top clipping in short viewports", () => {
  vi.stubGlobal("innerWidth", 760);
  vi.stubGlobal("innerHeight", 480);
  const observers: Array<{ cb: ResizeObserverCallback; targets: Set<Element> }> = [];
  class MockResizeObserver {
    private readonly entry: { cb: ResizeObserverCallback; targets: Set<Element> };
    constructor(cb: ResizeObserverCallback) {
      this.entry = { cb, targets: new Set() };
      observers.push(this.entry);
    }
    observe(target: Element) { this.entry.targets.add(target); }
    unobserve(target: Element) { this.entry.targets.delete(target); }
    disconnect() { this.entry.targets.clear(); }
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());

  composer({ left: 120, right: 700, top: 360, bottom: 450 });
  heldTray({ left: 120, right: 700, top: 60, bottom: 350 });

  render(
    <NoticeColumn>
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} role="alert" data-error-toast="">Collapsed error {i + 1}</div>
      ))}
    </NoticeColumn>,
  );

  const bottom = document.querySelector<HTMLElement>('[data-notice-column="bottom"]')!;
  const hoverRegion = document.querySelector<HTMLElement>("[data-notice-hover-region]")!;
  const badge = document.querySelector<HTMLElement>("[data-notice-overflow-badge]")!;
  const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;

  // Collapsed deck has 140px stack + 20px badge + 8px gap = 168px total.
  stack.getBoundingClientRect = () => rect({ left: 364, right: 744, top: 200, bottom: 340 });
  badge.getBoundingClientRect = () => rect({ left: 680, right: 744, top: 172, bottom: 192 });
  hoverRegion.getBoundingClientRect = () => rect({ left: 364, right: 744, top: 172, bottom: 340 });

  expect(hoverRegion.className).toContain("shrink-0");
  expect(stack.className).toContain("shrink-0");

  // Trigger multiple resize observer passes and assert the position stabilizes without shrinking.
  for (let i = 0; i < 3; i++) {
    act(() => {
      for (const observer of observers) {
        if (observer.targets.has(stack)) observer.cb([], {} as ResizeObserver);
      }
    });
  }

  // Clamped to TOP_SAFE_MARGIN (16) + hoverRegion height (168) = 184 -> bottom = 480 - 184 = 296px, maxHeight = 168px.
  expect(bottom.style.bottom).toBe("296px");
  expect(bottom.style.maxHeight).toBe("168px");
  const bottomEdgeY = 480 - Number.parseInt(bottom.style.bottom, 10);
  const topEdgeY = bottomEdgeY - Number.parseInt(bottom.style.maxHeight, 10);
  expect(topEdgeY).toBeGreaterThanOrEqual(16);
});

it("respects a visible top-column waiting notice when vertical space permits and cleans up observers on unmount", () => {
  const disconnectRo = vi.fn();
  const disconnectMo = vi.fn();
  const roCtor = vi.fn();
  const moCtor = vi.fn();
  class SpyResizeObserver {
    constructor() { roCtor(); }
    observe() {}
    unobserve() {}
    disconnect() { disconnectRo(); }
  }
  class SpyMutationObserver {
    constructor() { moCtor(); }
    observe() {}
    disconnect() { disconnectMo(); }
  }
  vi.stubGlobal("ResizeObserver", SpyResizeObserver);
  vi.stubGlobal("MutationObserver", SpyMutationObserver);
  const removeListenerSpy = vi.spyOn(window, "removeEventListener");

  composer({ left: 483, right: 1215, top: 756, bottom: 850 });
  heldTray({ left: 483, right: 1215, top: 574, bottom: 740 });
  const { unmount } = render(
    <NoticeColumn waiting={<div>Update ready</div>}>
      <div role="alert" data-error-toast="">Error 1</div>
      <div role="alert" data-error-toast="">Error 2</div>
    </NoticeColumn>,
  );

  const topCol = document.querySelector<HTMLElement>('[data-notice-column="top"]')!;
  const bottom = document.querySelector<HTMLElement>('[data-notice-column="bottom"]')!;
  const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;
  topCol.getBoundingClientRect = () => rect({ left: 1044, right: 1424, top: 88, bottom: 168 });

  const moCountBeforeHover = moCtor.mock.calls.length;
  const roCountBeforeHover = roCtor.mock.calls.length;

  // Hovering expands and re-measures against topCol (bottom=168 -> topLimitY=180 -> maxHeight=562-180=382px)
  // without tearing down and re-creating useBottomClearance's body MutationObserver or ResizeObserver.
  fireEvent.mouseEnter(stack);
  expect(bottom.style.bottom).toBe("338px");
  expect(bottom.style.maxHeight).toBe("382px");
  expect(stack.style.maxHeight).toBe("min(60dvh, 382px)");
  // Deck effect re-runs on expanded (1 MO), but useBottomClearance does not churn its body MO or RO.
  expect(moCtor.mock.calls.length).toBeLessThanOrEqual(moCountBeforeHover + 1);
  expect(roCtor.mock.calls.length).toBe(roCountBeforeHover);

  unmount();
  expect(disconnectRo).toHaveBeenCalled();
  expect(disconnectMo).toHaveBeenCalled();
  expect(removeListenerSpy).toHaveBeenCalledWith("resize", expect.any(Function));
});

it("does not run forced-layout polling intervals when idle", () => {
  vi.useFakeTimers();
  const setIntervalSpy = vi.spyOn(window, "setInterval");
  try {
    render(<NoticeColumn>{null}</NoticeColumn>);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(5000); });
    expect(setIntervalSpy).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("avoids observing document.body subtree and disconnects clearance observers when no error toast or held tray is mounted", async () => {
  const observed: Array<{ target: Node; options?: MutationObserverInit }> = [];
  const origObserve = MutationObserver.prototype.observe;
  const origDisconnect = MutationObserver.prototype.disconnect;
  const disconnected = vi.fn();
  vi.spyOn(MutationObserver.prototype, "observe").mockImplementation(function (
    this: MutationObserver,
    target: Node,
    options?: MutationObserverInit,
  ) {
    observed.push({ target, options });
    return origObserve.call(this, target, options);
  });
  vi.spyOn(MutationObserver.prototype, "disconnect").mockImplementation(function (this: MutationObserver) {
    disconnected();
    return origDisconnect.call(this);
  });

  const main = document.createElement("main");
  document.body.append(main);
  composer({ left: 483, right: 1215, top: 756, bottom: 850 });

  // Plain status toast only: no error toast and no held tray -> zero document.body observations.
  const view = render(
    <NoticeColumn>
      <div role="status">Saved successfully</div>
    </NoticeColumn>,
  );
  expect(observed.some((entry) => entry.target === document.body)).toBe(false);

  // When an error toast mounts, document.body is observed only with subtree:false (never subtree:true),
  // while subtree observation is narrowed to <main> and the toast stack.
  observed.length = 0;
  await act(async () => {
    view.rerender(
      <NoticeColumn>
        <div role="alert" data-error-toast="">Failed to sync</div>
      </NoticeColumn>,
    );
    await Promise.resolve();
  });
  const bodyCalls = observed.filter((entry) => entry.target === document.body);
  expect(bodyCalls.length).toBeGreaterThan(0);
  expect(bodyCalls.every((entry) => entry.options?.subtree === false)).toBe(true);
  expect(observed.some((entry) => entry.target === main && entry.options?.subtree === true)).toBe(true);
  expect(observed.every((entry) => !entry.options?.characterData)).toBe(true);
  expect(bodyCalls.every((entry) => !entry.options?.attributes)).toBe(true);

  // Removing the error toast disconnects clearance observers cleanly.
  disconnected.mockClear();
  await act(async () => {
    view.rerender(
      <NoticeColumn>
        <div role="status">Recovered</div>
      </NoticeColumn>,
    );
    await Promise.resolve();
  });
  expect(disconnected).toHaveBeenCalled();
});

it("uses measuredHeight instead of DEFAULT_BAND when known so compact single error toasts do not over-lift", () => {
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 1; });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  composer({ left: 483, right: 1215, top: 756, bottom: 850 });
  // An avoid element sitting 104px above the lifted toast baseline (744 - 640 = 104px):
  // a 56px toast fits cleanly between y=688 and y=744 without colliding, whereas DEFAULT_BAND=160 would over-lift it.
  const upperAvoid = document.createElement("div");
  upperAvoid.setAttribute("data-toast-avoid", "");
  upperAvoid.getBoundingClientRect = () => rect({ left: 483, right: 1215, top: 520, bottom: 640 });
  document.body.append(upperAvoid);

  render(
    <NoticeColumn>
      <div role="alert" data-error-toast="">Compact error</div>
    </NoticeColumn>,
  );

  const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;
  const hoverRegion = document.querySelector<HTMLElement>("[data-notice-hover-region]")!;
  const bottom = document.querySelector<HTMLElement>('[data-notice-column="bottom"]')!;
  stack.getBoundingClientRect = () => rect({ left: 1044, right: 1424, top: 688, bottom: 744 });
  hoverRegion.getBoundingClientRect = () => rect({ left: 1044, right: 1424, top: 688, bottom: 744 });

  act(() => {
    fireEvent(window, new Event("resize"));
  });
  expect(bottom.dataset.noticeLifted).toBe("true");
  // Clears composer.top (756) by 12px -> bottom edge at y=744 -> bottom = 900 - 744 = 156px (not over-lifted past upperAvoid).
  expect(bottom.style.bottom).toBe("156px");
});

/** A deck of error toasts over a composer that can be moved away, as opening the side panel does. */
function liftedDeck(children: React.ReactNode = <div role="alert" data-error-toast=""><button type="button">Try again</button></div>) {
  const observers: Array<() => void> = [];
  class MockResizeObserver {
    constructor(cb: ResizeObserverCallback) { observers.push(() => cb([], this as unknown as ResizeObserver)); }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", MockResizeObserver);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 0; });
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
  const box = composer({ left: 483, right: 1215, top: 756, bottom: 850 });
  const view = render(<NoticeColumn>{children}</NoticeColumn>);
  const bottom = document.querySelector<HTMLElement>('[data-notice-column="bottom"]')!;
  const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;
  const region = document.querySelector<HTMLElement>("[data-notice-hover-region]")!;
  expect(bottom.style.bottom).toBe("156px");
  return {
    ...view, bottom, stack, region,
    openPanel: () => {
      box.getBoundingClientRect = () => rect({ left: 100, right: 700, top: 756, bottom: 850 });
      act(() => { for (const run of observers) run(); });
    },
  };
}

it("stays where it is under the pointer when the page behind it moves, and moves once the pointer has left", () => {
  const { bottom, stack, region, openPanel } = liftedDeck();
  fireEvent.mouseEnter(stack);
  openPanel();
  expect(bottom.style.bottom).toBe("156px");
  fireEvent.mouseLeave(region);
  expect(bottom.style.bottom).toBe("");
});

it("stays where it is while the focus is in it", () => {
  const { bottom, openPanel } = liftedDeck();
  const button = screen.getByRole("button", { name: "Try again" });
  act(() => button.focus());
  openPanel();
  expect(bottom.style.bottom).toBe("156px");
  act(() => button.blur());
  expect(bottom.style.bottom).toBe("");
});

it("stays where it is from a touch's press until its click has come", () => {
  vi.useFakeTimers();
  try {
    const { bottom, openPanel } = liftedDeck();
    const button = screen.getByRole("button", { name: "Try again" });
    fireEvent.pointerDown(button, { pointerType: "touch" });
    openPanel();
    expect(bottom.style.bottom).toBe("156px");
    fireEvent.pointerUp(button, { pointerType: "touch" });
    expect(bottom.style.bottom).toBe("156px");
    fireEvent.click(button);
    act(() => void vi.advanceTimersByTime(500));
    expect(bottom.style.bottom).toBe("");
  } finally {
    vi.useRealTimers();
  }
});

it("lets go when the toast under the pointer is gone and the pointer is elsewhere, though no leave was sent", async () => {
  const { bottom, stack, rerender, openPanel } = liftedDeck(<><div role="alert" data-error-toast="">First</div><div role="alert" data-error-toast=""><button type="button">Try again</button></div></>);
  fireEvent.mouseEnter(stack);
  act(() => screen.getByRole("button", { name: "Try again" }).focus());
  openPanel();
  rerender(<NoticeColumn><div role="alert" data-error-toast="">First</div></NoticeColumn>);
  await waitFor(() => expect(stack.dataset.noticeCount).toBe("1"));
  fireEvent.pointerMove(document.body);
  await waitFor(() => expect(bottom.style.bottom).toBe(""));
});

it("puts a toast that arrives while the deck is in use on top, not under the pointer, and in its place afterwards", async () => {
  const toast = (name: string) => <div key={name} role="status">{name}</div>;
  const { rerender } = render(<NoticeColumn>{[toast("Closed")]}</NoticeColumn>);
  const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;
  fireEvent.mouseEnter(stack);
  rerender(<NoticeColumn>{["Closed", "Finished", "Failed"].map(toast)}</NoticeColumn>);
  await waitFor(() => expect(stack.dataset.noticeStackState).toBe("expanded"));
  expect(screen.getByText("Closed").style.order).toBe("");
  expect(Number(screen.getByText("Finished").style.order)).toBeLessThan(0);
  expect(Number(screen.getByText("Failed").style.order)).toBeLessThan(Number(screen.getByText("Finished").style.order));
  fireEvent.mouseLeave(document.querySelector("[data-notice-hover-region]")!);
  expect(screen.getByText("Finished").style.order).toBe("");
  expect(screen.getByText("Failed").dataset.noticeDepth).toBe("0");
});

it("leaves the room of a lower toast that goes away by itself until the deck is let go", async () => {
  const toast = (name: string) => <div key={name} role="status"><button type="button">{name}</button></div>;
  const { rerender } = render(<NoticeColumn>{["Undo", "Finished"].map(toast)}</NoticeColumn>);
  const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;
  const undo = screen.getByRole("button", { name: "Undo" });
  const card = undo.parentElement!;
  // Two cards of 100 px and a gap of 8: the deck shrinks by one of them, and grows with its padding.
  Object.defineProperty(card, "offsetTop", { value: 0, configurable: true });
  Object.defineProperty(stack, "offsetHeight", { configurable: true, get: () => stack.children.length * 108 - 8 + (Number.parseInt(stack.style.paddingBottom, 10) || 0) });
  // Nothing overflows, so there is nothing to scroll; jsdom would take any value.
  Object.defineProperty(stack, "scrollTop", { configurable: true, get: () => 0, set: () => undefined });
  fireEvent.mouseEnter(stack);
  fireEvent.pointerOver(undo);
  rerender(<NoticeColumn>{["Undo"].map(toast)}</NoticeColumn>);
  await waitFor(() => expect(stack.style.paddingBottom).toBe("108px"));
  fireEvent.mouseLeave(document.querySelector("[data-notice-hover-region]")!);
  expect(stack.style.paddingBottom).toBe("");
});
