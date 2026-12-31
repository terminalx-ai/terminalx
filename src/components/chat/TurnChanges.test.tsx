import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TurnChanges } from "./TurnChanges";
import { api } from "@/lib/api";
import { resetTurnReviewScope, takePendingTurnReview } from "@/lib/turnReviewScope";
import { resetPanelTabs, takePanelTab } from "@/lib/panelTab";

vi.mock("@/lib/api", () => ({ api: { turnCheckpoint: vi.fn(), keepTurn: vi.fn(), undoTurn: vi.fn(), restoreUndo: vi.fn() }, errorMessage: (e: unknown) => String(e) }));
const checkpoint = { sessionId: "session", tabId: "tab", seq: 7 };
const saved = { number: 2, reviewed: false, undone: false, files: [{ path: "shell-edit.ts", status: "modified", additions: 3, deletions: 1 }] };
const card = () => render(<TurnChanges changes={[]} cwd="/repo" checkpoint={checkpoint} />);
const expand = async () => {
  const toggle = await screen.findByTestId("turn-changes-toggle");
  if (toggle.getAttribute("aria-expanded") !== "true") fireEvent.click(toggle);
};
beforeEach(() => {
  vi.clearAllMocks();
  resetTurnReviewScope();
  resetPanelTabs();
  vi.mocked(api.turnCheckpoint).mockResolvedValue(saved as never);
});
afterEach(cleanup);

it("shows the checkpoint's files even when no tool reported an edit, and persists Keep", async () => {
  card();
  await expand();
  expect(await screen.findByRole("button", { name: "Keep" })).toBeDefined();
  expect(screen.getByText("shell-edit.ts")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Keep" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Keep" }));
  await waitFor(() => expect(screen.queryByRole("button", { name: "Undo turn" })).toBeNull());
  expect(api.keepTurn).toHaveBeenCalledWith("session", "tab", 7);
  expect(screen.getByRole("status").textContent).toBe("Kept");
});

it("says why a turn without a saved checkpoint can't be undone, beside the files its tools reported", async () => {
  const reason = "This turn can't be undone. Its files couldn't be saved when it ended.";
  vi.mocked(api.turnCheckpoint).mockResolvedValue({ number: 0, reviewed: false, undone: false, files: [], unavailableReason: reason, unrecorded: true } as never);
  render(<TurnChanges changes={[{ path: "/repo/edited.ts", kind: "update", added: 2, removed: 1 }]} cwd="/repo" checkpoint={checkpoint} />);
  expect((await screen.findByText(reason)).getAttribute("role")).toBe("status");
  await expand();
  expect(screen.getByText("edited.ts")).toBeDefined();
  expect(screen.queryByRole("button", { name: "Undo turn" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Keep" })).toBeNull();
  cleanup();
  // A turn that changed no file says nothing.
  const { container } = card();
  await waitFor(() => expect(api.turnCheckpoint).toHaveBeenCalledTimes(2));
  await Promise.resolve();
  expect(container.textContent).toBe("");
});

it("loads reviewed state after remounting", async () => {
  vi.mocked(api.turnCheckpoint).mockResolvedValue({ ...saved, reviewed: true } as never);
  card();
  expect(await screen.findByText("Kept")).toBeDefined();
  await expand();
  expect(screen.queryByRole("button", { name: "Undo turn" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Keep" })).toBeNull();
});

it("undoes the latest turn in one click", async () => {
  vi.mocked(api.undoTurn).mockResolvedValue({ overlap: [], token: "tree:index", undone: true });
  card();
  await expand();
  fireEvent.click(await screen.findByRole("button", { name: "Undo turn" }));
  expect(await screen.findByText("Undone")).toBeDefined();
  expect(api.undoTurn).toHaveBeenCalledWith("session", "tab", 7, null);
});

it("explains overlap before confirmation and sends the preview token only on Undo anyway", async () => {
  vi.mocked(api.undoTurn).mockResolvedValueOnce({ overlap: ["shell-edit.ts"], token: "current:index", undone: false })
    .mockResolvedValueOnce({ overlap: [], token: "current:index", undone: true });
  card();
  await expand();
  fireEvent.click(await screen.findByRole("button", { name: "Undo turn" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText(/Other tabs or sessions worked on these files during this turn/)).toBeDefined();
  expect(within(dialog).getByText("shell-edit.ts")).toBeDefined();
  expect(api.undoTurn).toHaveBeenCalledTimes(1);
  fireEvent.click(within(dialog).getByRole("button", { name: "Undo anyway" }));
  expect(await screen.findByText("Undone")).toBeDefined();
  expect(api.undoTurn).toHaveBeenLastCalledWith("session", "tab", 7, "current:index");
});

it("cancels an overlapping undo and leaves actions available", async () => {
  vi.mocked(api.undoTurn).mockResolvedValue({ overlap: ["shell-edit.ts"], token: "tree", undone: false });
  card();
  await expand();
  fireEvent.click(await screen.findByRole("button", { name: "Undo turn" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
  expect(api.undoTurn).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "Undo turn" })).toBeDefined();
});

it("keeps the actions after failure and prevents duplicate requests while busy", async () => {
  let reject!: (e: Error) => void;
  vi.mocked(api.undoTurn).mockReturnValue(new Promise((_, no) => { reject = no; }));
  card();
  await expand();
  fireEvent.click(await screen.findByRole("button", { name: "Undo turn" }));
  expect((screen.getByRole("button", { name: "Keep" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Undo turn" }));
  expect(api.undoTurn).toHaveBeenCalledTimes(1);
  reject(new Error("Agent is working"));
  expect((await screen.findByRole("alert")).textContent).toContain("Agent is working");
  expect((screen.getByRole("button", { name: "Undo turn" }) as HTMLButtonElement).disabled).toBe(false);
});

it("leaves legacy turns without checkpoints as expandable files", async () => {
  vi.mocked(api.turnCheckpoint).mockResolvedValue(null);
  render(<TurnChanges changes={[{ path: "old.ts", kind: "update", added: 1, removed: 0 }]} checkpoint={checkpoint} />);
  await waitFor(() => expect(api.turnCheckpoint).toHaveBeenCalled());
  await expand();
  expect(screen.getByText("old.ts")).toBeDefined();
  expect(screen.queryByRole("button", { name: "Undo turn" })).toBeNull();
});

const backupRef = "refs/raccoon-checkpoints/session/tab-7/before-undo";

it("exposes the Undo backup and restores it in one click", async () => {
  vi.mocked(api.undoTurn).mockResolvedValue({ overlap: [], token: "tree:index", undone: true, backupRef });
  vi.mocked(api.restoreUndo).mockResolvedValue({ overlap: [], token: "restored", undone: true });
  card();
  await expand();
  fireEvent.click(await screen.findByRole("button", { name: "Undo turn" }));
  const restore = await screen.findByRole("button", { name: "Restore what Undo removed" });
  expect(restore.getAttribute("title")).toContain(backupRef);
  fireEvent.click(restore);
  expect(await screen.findByText("Restored")).toBeDefined();
  expect(api.restoreUndo).toHaveBeenCalledWith("session", "tab", 7, null);
  expect(screen.queryByRole("button", { name: "Restore what Undo removed" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Undo turn" })).toBeNull();
});

it("loads the backup on remount and requires confirmation before replacing newer edits", async () => {
  vi.mocked(api.turnCheckpoint).mockResolvedValue({ ...saved, reviewed: true, undone: true, backupRef } as never);
  vi.mocked(api.restoreUndo).mockResolvedValueOnce({ overlap: ["shell-edit.ts"], token: "restore:new:index", undone: false })
    .mockResolvedValueOnce({ overlap: [], token: "restored", undone: true });
  card();
  await expand();
  fireEvent.click(await screen.findByRole("button", { name: "Restore what Undo removed" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText(/These files changed after Undo/)).toBeDefined();
  expect(api.restoreUndo).toHaveBeenCalledTimes(1);
  fireEvent.click(within(dialog).getByRole("button", { name: "Restore anyway" }));
  expect(await screen.findByText("Restored")).toBeDefined();
  expect(api.restoreUndo).toHaveBeenLastCalledWith("session", "tab", 7, "restore:new:index");
});

it("keeps recovery available after cancellation or failure", async () => {
  vi.mocked(api.turnCheckpoint).mockResolvedValue({ ...saved, reviewed: true, undone: true, backupRef } as never);
  vi.mocked(api.restoreUndo).mockResolvedValueOnce({ overlap: ["shell-edit.ts"], token: "restore:new:index", undone: false })
    .mockRejectedValueOnce(new Error("Agent is working"));
  card();
  await expand();
  fireEvent.click(await screen.findByRole("button", { name: "Restore what Undo removed" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
  expect(api.restoreUndo).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Restore what Undo removed" }));
  expect((await screen.findByRole("alert")).textContent).toContain("Agent is working");
  expect(screen.getByText("Undone")).toBeDefined();
  expect((screen.getByRole("button", { name: "Restore what Undo removed" }) as HTMLButtonElement).disabled).toBe(false);
});

it("explains an expired checkpoint without offering an unsafe restore", async () => {
  vi.mocked(api.turnCheckpoint).mockResolvedValue({ ...saved, unavailableReason: "This checkpoint has expired under the workspace retention limit." } as never);
  card();
  expect(await screen.findByText(/checkpoint has expired/)).toBeDefined();
  await expand();
  expect(screen.getByText("shell-edit.ts")).toBeDefined();
  expect(screen.queryByRole("button", { name: "Undo turn" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Keep" })).toBeNull();
});

it("reads and reviews a remote tab's turn through its runtime, not this computer (#1326)", async () => {
  const remote = { get: vi.fn().mockResolvedValue(saved), keep: vi.fn().mockResolvedValue(undefined), undo: vi.fn().mockResolvedValue({ overlap: [], token: "", undone: true }), restore: vi.fn() };
  render(<TurnChanges changes={[]} checkpoint={{ ...checkpoint, api: remote }} />);
  await expand();
  fireEvent.click(await screen.findByRole("button", { name: "Undo turn" }));
  expect(await screen.findByText("Undone")).toBeDefined();
  expect(remote.get).toHaveBeenCalledWith("session", "tab", 7);
  expect(remote.undo).toHaveBeenCalledWith("session", "tab", 7, null);
  expect(api.turnCheckpoint).not.toHaveBeenCalled();
  expect(api.undoTurn).not.toHaveBeenCalled();
});

it("shows a viewer what a remote turn changed, with nothing to keep, undo or restore (#1326)", async () => {
  const remote = { readOnly: true, get: vi.fn().mockResolvedValue({ ...saved, undone: true, reviewed: true, backupRef: "refs/backup" }), keep: vi.fn(), undo: vi.fn(), restore: vi.fn() };
  render(<TurnChanges changes={[]} checkpoint={{ ...checkpoint, api: remote }} />);
  expect(await screen.findByText("Undone")).toBeDefined();
  await expand();
  expect(screen.getByText("shell-edit.ts")).toBeDefined();
  for (const name of ["Undo turn", "Keep", "Restore what Undo removed"]) expect(screen.queryByRole("button", { name })).toBeNull();
});

it("warns that Undo is about to expire for an unreviewed turn", async () => {
  vi.mocked(api.turnCheckpoint).mockResolvedValue({ ...saved, expiresIn: 3 } as never);
  card();
  expect(await screen.findByText("Undo for this turn expires after 3 more turns in this workspace.")).toBeDefined();
  await expand();
  expect(screen.getByRole("button", { name: "Undo turn" })).toBeDefined();
});

it("says the next turn when only one is left, and nothing once the turn is reviewed", async () => {
  vi.mocked(api.turnCheckpoint).mockResolvedValue({ ...saved, expiresIn: 1 } as never);
  card();
  expect(await screen.findByText("Undo for this turn expires after the next turn in this workspace.")).toBeDefined();
  cleanup();
  vi.mocked(api.turnCheckpoint).mockResolvedValue({ ...saved, reviewed: true, expiresIn: 1 } as never);
  card();
  expect(await screen.findByText("Kept")).toBeDefined();
  expect(screen.queryByText(/expires after/)).toBeNull();
});

it("asks before Keep, and says Undo goes with it", async () => {
  card();
  await expand();
  fireEvent.click(await screen.findByRole("button", { name: "Keep" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText("Keep turn 2's changes?")).toBeDefined();
  expect(within(dialog).getByText("Undo for this turn will no longer be offered.")).toBeDefined();
  expect(api.keepTurn).not.toHaveBeenCalled();
});

it("cancelling Keep leaves Undo available", async () => {
  card();
  await expand();
  fireEvent.click(await screen.findByRole("button", { name: "Keep" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(api.keepTurn).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Undo turn" })).toBeDefined();
});

it("says a turn's changes could not be read, and reads them again on Retry (3.6)", async () => {
  vi.mocked(api.turnCheckpoint).mockRejectedValueOnce("the store is locked");
  card();
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Couldn’t read this turn’s changes. the store is locked");
  fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
  await expand();
  expect(await screen.findByText("shell-edit.ts")).toBeDefined();
  expect(api.turnCheckpoint).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("renders the compact file-count + diff-stat summary bar, toggles the file list, and opens turn Review", () => {
  const many = [
    { path: "/repo/src/a.ts", kind: "update" as const, added: 5, removed: 1 },
    { path: "/repo/src/b.ts", kind: "update" as const, added: 2, removed: 0 },
    { path: "/repo/src/c.ts", kind: "create" as const, added: 10, removed: 0 },
    { path: "/repo/src/d.ts", kind: "update" as const, added: 1, removed: 3 },
  ];
  render(
    <TurnChanges
      changes={many}
      cwd="/repo"
      linkContext={{ sessionId: "sess-1", cwd: "/repo" }}
      range={{ base: "base-sha", head: "head-sha" }}
      turnPrompt="yes go ahead and fix it"
    />,
  );
  const toggle = screen.getByTestId("turn-changes-toggle");
  expect(toggle.textContent).toContain("4 files changed");
  expect(toggle.textContent).toContain("+18");
  expect(toggle.textContent).toContain("−4");
  expect(screen.queryByTestId("turn-changes-list")).toBeNull();

  // Expand and collapse file list
  fireEvent.click(toggle);
  expect(screen.getByText("a.ts")).toBeDefined();
  expect(screen.getByText("d.ts")).toBeDefined();
  fireEvent.click(toggle);
  expect(screen.queryByTestId("turn-changes-list")).toBeNull();

  // Click Review -> opens right panel on changes tab with turn review payload
  fireEvent.click(screen.getByTestId("turn-changes-review"));
  expect(takePanelTab()).toBe("changes");
  expect(takePendingTurnReview("local:/repo", "sess-1")).toMatchObject({
    promptLabel: "yes go ahead and fix it",
    range: { base: "base-sha", head: "head-sha" },
    paths: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"],
  });
});

it("keeps inset focus rings, narrow-width truncation, and zero native form controls on TurnChanges", () => {
  const { container } = render(
    <TurnChanges
      changes={[
        { path: "/repo/src/components/chat/very-long-component-filename-for-narrow-check.tsx", kind: "update", added: 12, removed: 3 },
      ]}
      cwd="/repo"
      linkContext={{ sessionId: "sess-narrow", cwd: "/repo" }}
      range={{ base: "b1", head: "h1" }}
      turnPrompt="Polish narrow layout"
    />,
  );

  const cardEl = screen.getByTestId("turn-changes");
  // A line of the conversation, not a card in it.
  expect(cardEl.className).not.toMatch(/border|hairline|rounded|bg-/);
  expect(container.querySelectorAll("select")).toHaveLength(0);
  expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);

  const toggle = screen.getByTestId("turn-changes-toggle");
  const reviewBtn = screen.getByTestId("turn-changes-review");
  expect(toggle.className).toContain("focus-visible:ring-inset");
  expect(toggle.className).toContain("min-w-0");
  expect(reviewBtn.className).toContain("focus-visible:ring-2");

  fireEvent.click(toggle);
  const fileRow = within(screen.getByTestId("turn-changes-list")).getByRole("button");
  expect(fileRow.className).toContain("focus-visible:ring-inset");
  expect(fileRow.className).toContain("min-w-0");
  const fileNameSpan = within(fileRow).getByText("very-long-component-filename-for-narrow-check.tsx");
  expect(fileNameSpan.className).toContain("max-w-[65%]");
  expect(fileNameSpan.className).not.toContain("shrink-0");
});
