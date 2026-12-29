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

it.each([
  ["an error toast", <div role="alert" data-error-toast="">Couldn't resume the held messages</div>],
  ["a runtime notice", <aside role="status" data-local-runtime-notice="">The background runtime stopped</aside>],
])("keeps %s in the bottom-right corner over a composer and a held follow-ups tray", (_, notice) => {
  composer({ left: 483, right: 1215, top: 756, bottom: 850 });
  heldTray({ left: 483, right: 1215, top: 574, bottom: 740 });
  render(<NoticeColumn>{notice}</NoticeColumn>);
  fireEvent(window, new Event("resize"));

  const bottom = document.querySelector<HTMLElement>('[data-notice-column="bottom"]')!;
  expect(bottom.className).toContain("bottom-8");
  expect(bottom.className).toContain("right-4");
  expect(bottom.style.bottom).toBe("");
  expect(bottom.style.maxHeight).toBe("");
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

it("stays open from a touch's press until its click has come", () => {
  vi.useFakeTimers();
  try {
    render(<NoticeColumn><div role="alert">First</div><div role="alert"><button type="button">Try again</button></div></NoticeColumn>);
    const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;
    const button = screen.getByRole("button", { name: "Try again" });
    fireEvent.pointerDown(button, { pointerType: "touch" });
    expect(stack.dataset.noticeStackState).toBe("expanded");
    fireEvent.pointerUp(button, { pointerType: "touch" });
    expect(stack.dataset.noticeStackState).toBe("expanded");
    fireEvent.click(button);
    act(() => void vi.advanceTimersByTime(500));
    expect(stack.dataset.noticeStackState).toBe("collapsed");
  } finally {
    vi.useRealTimers();
  }
});

it("lets go when the toast under the pointer is gone and the pointer is elsewhere, though no leave was sent", async () => {
  const toast = (name: string) => <div key={name} role="alert"><button type="button">{name}</button></div>;
  const { rerender } = render(<NoticeColumn>{["First", "Second", "Third"].map(toast)}</NoticeColumn>);
  const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;
  fireEvent.mouseEnter(stack);
  act(() => screen.getByRole("button", { name: "Third" }).focus());
  rerender(<NoticeColumn>{["First", "Second"].map(toast)}</NoticeColumn>);
  await waitFor(() => expect(stack.dataset.noticeCount).toBe("2"));
  expect(stack.dataset.noticeStackState).toBe("expanded");
  fireEvent.pointerMove(document.body);
  await waitFor(() => expect(stack.dataset.noticeStackState).toBe("collapsed"));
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
