import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const updater = vi.hoisted(() => ({ check: vi.fn(), relaunch: vi.fn(), install: vi.fn() }));
const runtime = vi.hoisted(() => ({ work: vi.fn(), planUpdate: vi.fn(), handOverInstalled: vi.fn() }));
/** What happened, in order: the plan must be left after installing and before relaunching. */
const steps = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/nativeUpdater", () => ({ check: updater.check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: updater.relaunch }));
vi.mock("@/components/ui/tooltip", () => ({ TooltipProvider: ({ children }: { children: React.ReactNode }) => children, WithTooltip: ({ children }: { children: React.ReactNode }) => children }));
vi.mock("@/lib/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/api")>()), localRuntime: runtime }));

import { UpdateButton, UpdateNotice } from "./UpdateNotice";
import { checkForUpdate } from "@/lib/updates";

afterEach(cleanup);
beforeEach(() => {
  try {
    localStorage.clear();
  } catch {
    /* no storage in this environment */
  }
  steps.length = 0;
  updater.install.mockReset().mockImplementation(async (progress: (event: unknown) => void) => {
    progress({ event: "Started", data: { contentLength: 10 } });
    progress({ event: "Progress", data: { chunkLength: 10 } });
    steps.push("install");
  });
  updater.relaunch.mockReset().mockImplementation(async () => { steps.push("relaunch"); });
  // Nothing under way in the runtime attached.
  runtime.work.mockReset().mockImplementation(async () => { steps.push("read"); return { epoch: "owner", work: [], readAt: 1_000 }; });
  runtime.planUpdate.mockReset().mockImplementation(async (epoch: string, forced: boolean, quietSince: number | null) => {
    steps.push("plan");
    return { epoch, forced, quietSince, madeAt: 2_000, madeBy: 1 };
  });
  runtime.handOverInstalled.mockReset().mockImplementation(async () => { steps.push("handover"); return true; });
});

describe("an update the app found by itself", () => {
  it("shows the Update button and the corner card, closes the card for that version only, and installs from either", async () => {
    updater.check.mockResolvedValue({ version: "9.9.9", downloadAndInstall: updater.install });
    render(
      <>
        <UpdateButton />
        <UpdateNotice />
      </>,
    );
    expect(screen.queryByTestId("sidebar-update")).toBeNull();
    await act(() => checkForUpdate({ quiet: true }));
    expect(screen.getByTestId("sidebar-update").textContent).toContain("Update");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("status", { name: "Update available" }).textContent).toContain("TerminalX 9.9.9");

    // Later: the card goes, the button stays.
    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    expect(screen.queryByTestId("update-notice")).toBeNull();
    expect(screen.getByTestId("sidebar-update")).toBeTruthy();

    fireEvent.click(screen.getByTestId("sidebar-update"));
    await vi.waitFor(() => expect(updater.relaunch).toHaveBeenCalledOnce());
    expect(updater.install).toHaveBeenCalledOnce();
  });

  it("keeps quiet when a background check fails, and says nothing when there is no update", async () => {
    // A window that has found nothing yet.
    vi.resetModules();
    const { checkForUpdate } = await import("@/lib/updates");
    const { UpdateNotice } = await import("./UpdateNotice");
    updater.check.mockRejectedValueOnce(new Error("offline"));
    render(<UpdateNotice />);
    const state = await checkForUpdate({ quiet: true });
    expect(state.kind).not.toBe("error");
    updater.check.mockResolvedValueOnce(null);
    expect((await checkForUpdate({ quiet: true })).kind).toBe("none");
    expect(screen.queryByTestId("update-notice")).toBeNull();
  });
});

/** A window that has found the update, with a store of its own. */
async function found() {
  vi.resetModules();
  const updates = await import("@/lib/updates");
  const { UpdateButton, UpdateNotice } = await import("./UpdateNotice");
  updater.check.mockResolvedValue({ version: "9.9.9", downloadAndInstall: updater.install });
  render(
    <>
      <UpdateButton />
      <UpdateNotice />
    </>,
  );
  await act(() => updates.checkForUpdate({ quiet: true }));
  return updates;
}

const turn = "Claude Code in “Fix login” (Review), in the middle of a turn";
const terminal = "The terminal “npm run dev” in “Web”";

describe("the runtime the update comes with (#766)", () => {
  it("with nothing under way, installs, leaves the runtime to be moved as the app relaunches, and asks nothing", async () => {
    await found();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Update and relaunch" })); });
    await vi.waitFor(() => expect(updater.relaunch).toHaveBeenCalledOnce());
    // The runtime moves to the update's own before the relaunch, so the app
    // that opens has nothing to update, and nothing to say about it.
    expect(steps).toEqual(["read", "install", "plan", "handover", "relaunch"]);
    expect(runtime.handOverInstalled).toHaveBeenCalledExactlyOnceWith("owner", []);
    // Quiet since that reading, if still quiet just before the relaunch.
    expect(runtime.planUpdate).toHaveBeenCalledExactlyOnceWith("owner", false, 1_000, []);
    expect(screen.queryByTestId("update-choice")).toBeNull();
  });

  it("lists work at risk before installation and requires an explicit choice to stop it", async () => {
    runtime.work.mockResolvedValue({ epoch: "owner", work: [turn, terminal], readAt: 1_000 });
    await found();
    // From the sidebar's button, with the corner card closed for this version.
    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    await act(async () => { fireEvent.click(screen.getByTestId("sidebar-update")); });
    const card = screen.getByRole("dialog", { name: "Update to TerminalX 9.9.9" });
    expect(card.textContent).toContain("Update to TerminalX 9.9.9");
    expect(card.textContent).toContain("They can go on through the update.");
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([turn, terminal]);
    expect(card.textContent).toContain("What was cut short does not resume by itself.");
    expect(card.textContent).toContain("The runtime under this work updates by itself once the work ends.");
    expect(updater.install).not.toHaveBeenCalled();
    expect(screen.getByTestId("sidebar-update")).toBeTruthy();

    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Stop work and update" })); });
    await vi.waitFor(() => expect(updater.relaunch).toHaveBeenCalledOnce());
    expect(steps).toEqual(["install", "plan", "handover", "relaunch"]);
    expect(runtime.planUpdate).toHaveBeenCalledExactlyOnceWith("owner", true, null, []);
  });

  it("Stop work and update for a runtime that is handed over stops only what the card listed (#765 review)", async () => {
    const shown = { kind: "turn", sessionId: "s1", tabId: "t1", harness: "gemini" };
    runtime.work.mockResolvedValue({ epoch: "owner", work: ["Gemini in “Docs”, in the middle of a turn"], unkept: [shown], readAt: 1_000 });
    await found();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Update and relaunch" })); });
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Gemini in “Docs”, in the middle of a turn"]);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Stop work and update" })); });
    await vi.waitFor(() => expect(updater.relaunch).toHaveBeenCalledOnce());
    expect(runtime.planUpdate).toHaveBeenCalledExactlyOnceWith("owner", true, null, [shown]);
    expect(runtime.handOverInstalled).toHaveBeenCalledExactlyOnceWith("owner", [shown]);
  });

  it("Keep work running relaunches the app without authorizing any stops", async () => {
    const shown = { kind: "turn", sessionId: "s1", tabId: "t1", harness: "antigravity" };
    runtime.work.mockResolvedValue({ epoch: "owner", work: ["Antigravity in “Fix login”, in the middle of a turn"], unkept: [shown], readAt: 1_000 });
    await found();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Update and relaunch" })); });
    expect(screen.getByTestId("update-choice").textContent).toContain("Everything updates now. What was cut short does not resume by itself.");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Keep work running" })); });
    await vi.waitFor(() => expect(updater.relaunch).toHaveBeenCalledOnce());
    expect(runtime.planUpdate).toHaveBeenCalledExactlyOnceWith("owner", false, null, []);
    // Nothing the reader did not agree to is stopped for it.
    expect(runtime.handOverInstalled).toHaveBeenCalledExactlyOnceWith("owner", []);
  });

  it("closing the choice updates nothing, and a background check does not take it away", async () => {
    runtime.work.mockResolvedValue({ epoch: "owner", work: [terminal], readAt: 1_000 });
    const updates = await found();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Update and relaunch" })); });
    expect((await updates.checkForUpdate({ quiet: true })).kind).toBe("choosing");
    expect(screen.getByTestId("update-choice")).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Not now" })); });
    expect(screen.queryByTestId("update-choice")).toBeNull();
    expect(screen.getByTestId("update-notice")).toBeTruthy();
    expect(updater.install).not.toHaveBeenCalled();
    expect(runtime.planUpdate).not.toHaveBeenCalled();
  });

  it("dismisses the update choice dialog on Escape", async () => {
    runtime.work.mockResolvedValue({ epoch: "owner", work: [terminal], readAt: 1_000 });
    await found();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Update and relaunch" })); });
    const dialog = screen.getByRole("dialog", { name: "Update to TerminalX 9.9.9" });
    await act(async () => { fireEvent.keyDown(dialog, { key: "Escape" }); });
    expect(screen.queryByTestId("update-choice")).toBeNull();
    expect(screen.getByTestId("update-notice")).toBeTruthy();
  });

  it("updates when the runtime cannot be read, or the plan cannot be left: the relaunched app then waits by itself, and says so", async () => {
    runtime.work.mockRejectedValue("The TerminalX runtime is not attached.");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await found();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Update and relaunch" })); });
    await vi.waitFor(() => expect(updater.relaunch).toHaveBeenCalledOnce());
    expect(runtime.planUpdate).not.toHaveBeenCalled();

    runtime.work.mockResolvedValue({ epoch: "owner", work: [turn], readAt: 1_000 });
    runtime.planUpdate.mockRejectedValue("disk full");
    await found();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Update and relaunch" })); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Stop work and update" })); });
    await vi.waitFor(() => expect(updater.relaunch).toHaveBeenCalledTimes(2));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("disk full"));
    warn.mockRestore();
  });

  it("a failed install says why and leaves no plan behind", async () => {
    updater.install.mockRejectedValue(new Error("signature mismatch"));
    const updates = await found();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Update and relaunch" })); });
    await vi.waitFor(() => expect(updates.getUpdateState().kind).toBe("error"));
    expect(updates.getUpdateState()).toEqual({ kind: "error", message: expect.stringContaining("signature mismatch") });
    expect(runtime.planUpdate).not.toHaveBeenCalled();
    expect(updater.relaunch).not.toHaveBeenCalled();
  });

  it("waits for the runtime to confirm idle even when the window shows no active tabs", async () => {
    await found();
    const prefs = await import("@/lib/prefs");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    runtime.work.mockRejectedValueOnce(new Error("reconnecting"));
    vi.useFakeTimers();
    try {
      await act(async () => { prefs.setPrefs({ restartToUpdateWhenIdle: true }); });
      expect(runtime.work).toHaveBeenCalled();
      expect(updater.install).not.toHaveBeenCalled();
      runtime.work.mockResolvedValueOnce({ epoch: "owner", work: [turn], readAt: 1_000 });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(updater.install).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(updater.relaunch).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it("restarts automatically when idle is enabled only after working and queued tabs finish (PRO-304)", async () => {
    vi.resetModules();
    const prefs = await import("@/lib/prefs");
    const sessions = await import("@/lib/sessions");
    const idleUpdate = await import("@/lib/idleUpdate");
    const updates = await import("@/lib/updates");

    prefs.setPrefs({ restartToUpdateWhenIdle: true });
    sessions.upsertSession({
      id: "s-idle",
      kind: "quick",
      projectPath: "/p",
      cwd: "/p",
      worktreeRemoved: false,
      title: "Active work",
      created: "x",
      modified: "x",
      archived: false,
      pinned: false,
      activeTab: "t-idle",
      tabs: [{ id: "t-idle", harness: "claude", model: "", permissionMode: "default", status: "in_progress", created: "x", modified: "x" }],
    });
    updater.check.mockResolvedValue({ version: "9.9.9", downloadAndInstall: updater.install });

    await act(() => updates.checkForUpdate({ quiet: true }));
    expect(updater.install).not.toHaveBeenCalled();

    // Still blocked while a queued message is held.
    idleUpdate.noteTabHeldCount("t-idle", 1);
    sessions.upsertSession({
      id: "s-idle",
      kind: "quick",
      projectPath: "/p",
      cwd: "/p",
      worktreeRemoved: false,
      title: "Active work",
      created: "x",
      modified: "x",
      archived: false,
      pinned: false,
      activeTab: "t-idle",
      tabs: [{ id: "t-idle", harness: "claude", model: "", permissionMode: "default", status: "completed", created: "x", modified: "x" }],
    });
    expect(updater.install).not.toHaveBeenCalled();

    // Once idle (no working tab and no queued message), install and relaunch fire.
    await act(async () => {
      idleUpdate.noteTabHeldCount("t-idle", 0);
    });
    await vi.waitFor(() => expect(updater.relaunch).toHaveBeenCalledOnce());
    expect(updater.install).toHaveBeenCalledOnce();
  });
});

describe("bottom-right notification card layout and deck integration", () => {
  it("uses the standard notification flex layout with Update CTA before Later and dismisses via the Dismiss button", async () => {
    await found();
    const notice = screen.getByTestId("update-notice");
    expect(notice.tagName).toBe("ASIDE");
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.getAttribute("aria-label")).toBe("Update available");
    expect(notice.className).toContain("flex");
    expect(notice.className).toContain("items-start");
    expect(notice.className).toContain("gap-2.5");
    expect(notice.className).toContain("p-3");
    expect(notice.className).toContain("text-card-foreground");

    // Three flex items: leading icon, content column, trailing inline Dismiss button.
    const children = Array.from(notice.children);
    expect(children).toHaveLength(3);
    const [icon, content, dismiss] = children;
    expect(icon.tagName.toLowerCase()).toBe("svg");
    expect(content.className).toContain("min-w-0");
    expect(content.className).toContain("flex-1");
    expect(dismiss).toBe(screen.getByRole("button", { name: "Dismiss" }));
    expect(dismiss.className).not.toContain("absolute");

    // Left-aligned CTA row inside the content column with Update and relaunch before Later.
    const updateCta = screen.getByRole("button", { name: "Update and relaunch" });
    const laterCta = screen.getByRole("button", { name: "Later" });
    expect(content.contains(updateCta)).toBe(true);
    expect(content.contains(laterCta)).toBe(true);
    const ctaRow = updateCta.parentElement!;
    expect(ctaRow).toBe(laterCta.parentElement);
    expect(ctaRow.className).toContain("flex");
    expect(ctaRow.className).not.toContain("justify-end");
    expect(Array.from(ctaRow.querySelectorAll("button"))).toEqual([updateCta, laterCta]);

    // Dismissing via the trailing Dismiss button hides the notice while keeping the sidebar Update button.
    fireEvent.click(dismiss);
    expect(screen.queryByTestId("update-notice")).toBeNull();
    expect(screen.getByTestId("sidebar-update")).toBeTruthy();
  });

  it("dismisses the update notice on Escape and stops key propagation", async () => {
    vi.resetModules();
    const updates = await import("@/lib/updates");
    const { UpdateNotice } = await import("./UpdateNotice");
    updater.check.mockResolvedValue({ version: "9.9.9", downloadAndInstall: updater.install });
    const parentKeyDown = vi.fn();

    render(
      <div onKeyDown={parentKeyDown}>
        <UpdateNotice />
      </div>,
    );
    await act(() => updates.checkForUpdate({ quiet: true }));

    const notice = screen.getByTestId("update-notice");
    fireEvent.keyDown(notice, { key: "Enter" });
    expect(screen.getByTestId("update-notice")).toBeTruthy();
    expect(parentKeyDown).toHaveBeenCalledOnce();

    parentKeyDown.mockClear();
    fireEvent.keyDown(notice, { key: "Escape" });
    expect(screen.queryByTestId("update-notice")).toBeNull();
    expect(parentKeyDown).not.toHaveBeenCalled();
  });

  it("renders in NoticeColumn's bottom-right stack, clubs with other notices, and leaves the stack cleanly when opening the choice dialog", async () => {
    vi.resetModules();
    const updates = await import("@/lib/updates");
    const { UpdateNotice } = await import("./UpdateNotice");
    const { NoticeColumn } = await import("@/components/ui/NoticeColumn");
    runtime.work.mockResolvedValue({ epoch: "owner", work: [terminal], readAt: 1_000 });
    updater.check.mockResolvedValue({ version: "9.9.9", downloadAndInstall: updater.install });

    render(
      <NoticeColumn>
        <div role="status" data-testid="other-notice">Claude Code finished</div>
        <UpdateNotice />
      </NoticeColumn>,
    );
    await act(() => updates.checkForUpdate({ quiet: true }));

    const notice = screen.getByTestId("update-notice");
    const topColumn = document.querySelector<HTMLElement>('[data-notice-column="top"]')!;
    const bottomColumn = document.querySelector<HTMLElement>('[data-notice-column="bottom"]')!;
    const stack = document.querySelector<HTMLElement>("[data-notice-stack]")!;

    expect(notice.closest("[data-notice-column]")).toBe(bottomColumn);
    expect(topColumn.contains(notice)).toBe(false);
    expect(stack.contains(notice)).toBe(true);
    await vi.waitFor(() => expect(stack.dataset.noticeCount).toBe("2"));
    expect(stack.dataset.noticeStackState).toBe("collapsed");

    // Transitioning to "choosing" opens the modal dialog and removes the card from the stack.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Update and relaunch" }));
    });
    expect(screen.getByRole("dialog", { name: "Update to TerminalX 9.9.9" })).toBeTruthy();
    expect(screen.queryByTestId("update-notice")).toBeNull();
    await vi.waitFor(() => expect(stack.dataset.noticeCount).toBe("1"));
    expect(stack.dataset.noticeStackState).toBe("single");

    // Cancelling the modal returns the update notice to the bottom-right stack.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    });
    expect(screen.queryByTestId("update-choice")).toBeNull();
    expect(stack.contains(screen.getByTestId("update-notice"))).toBe(true);
    await vi.waitFor(() => expect(stack.dataset.noticeCount).toBe("2"));
  });
});
