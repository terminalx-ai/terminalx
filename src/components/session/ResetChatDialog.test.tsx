import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ResetChatPreview } from "@/lib/api";

const mocks = vi.hoisted(() => ({ reset: vi.fn(), previewReset: vi.fn() }));
vi.mock("@/lib/api", () => ({ errorMessage: String }));

import { ResetChatDialog, overlapRefusal } from "./ResetChatDialog";

const emptyPreview: ResetChatPreview = {
  canRevertFiles: true,
  unavailableReason: null,
  files: [],
  overlap: [],
  overlapToken: null,
  isRunning: false,
  rewindStrategy: "nativeJsonl",
};

const changedPreview: ResetChatPreview = {
  canRevertFiles: true,
  unavailableReason: null,
  files: [
    { path: "docs/deep-audit-5-preview-tracks.md", status: "deleted", additions: 0, deletions: 0 },
    { path: "plan.json", status: "modified", additions: 13, deletions: 13 },
    { path: "deleted-before.ts", status: "added", additions: 4, deletions: 0 },
  ],
  overlap: [],
  overlapToken: null,
  isRunning: false,
  rewindStrategy: "nativeJsonl",
};

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  mocks.reset.mockResolvedValue(null);
  mocks.previewReset.mockResolvedValue(emptyPreview);
});

function show(
  endSeq: number | null = 9,
  extra: Partial<Parameters<typeof ResetChatDialog>[0]> = {},
) {
  const onClose = vi.fn();
  const onWarning = vi.fn();
  const onSuccess = vi.fn();
  render(
    <ResetChatDialog
      reset={mocks.reset}
      previewReset={endSeq === null ? undefined : mocks.previewReset}
      endSeq={endSeq}
      boundary="beforeTurn"
      onClose={onClose}
      onSuccess={onSuccess}
      onWarning={onWarning}
      {...extra}
    />,
  );
  return { onClose, onWarning, onSuccess };
}

it("asks before undoing a turn, with no code changes when preview returns 0 files and submits on Enter", async () => {
  const { onClose, onSuccess } = show(9);
  expect(screen.getByRole("heading", { name: "Undo this turn?" })).toBeTruthy();
  await waitFor(() =>
    expect(screen.getByText("The chat goes back to this message. No file changes.")).toBeTruthy(),
  );
  const checkbox = screen.getByRole("checkbox", { name: "Revert file changes" }) as HTMLInputElement;
  expect(checkbox.checked).toBe(true);
  expect(screen.queryByTestId("reset-preview-files")).toBeNull();
  expect(mocks.previewReset).toHaveBeenCalledWith(9, "beforeTurn");

  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter" });
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(mocks.reset).toHaveBeenCalledWith(9, true, null, "beforeTurn");
  expect(onSuccess).toHaveBeenCalledWith({ resetFiles: true });
});

it("renders file statuses (Delete, +N -M, Restore) and hides list when Revert file changes is unchecked", async () => {
  mocks.previewReset.mockResolvedValueOnce(changedPreview);
  const { onClose } = show(9);

  await waitFor(() =>
    expect(screen.getByText("The chat goes back to this message, and these files with it:")).toBeTruthy(),
  );
  const list = screen.getByTestId("reset-preview-files");
  expect(list.textContent).toContain("deep-audit-5-preview-tracks.md");
  expect(list.textContent).toContain("Delete");
  expect(list.textContent).toContain("plan.json");
  expect(list.textContent).toContain("+13");
  expect(list.textContent).toContain("-13");
  expect(list.textContent).toContain("deleted-before.ts");
  expect(list.textContent).toContain("Restore");

  fireEvent.click(screen.getByRole("checkbox", { name: "Revert file changes" }));
  expect(screen.getByText("The chat goes back to this message. No file changes.")).toBeTruthy();
  expect(screen.queryByTestId("reset-preview-files")).toBeNull();

  fireEvent.click(screen.getByTestId("reset-confirm-button"));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(mocks.reset).toHaveBeenCalledWith(9, false, null, "beforeTurn");
});

it("disables Revert file changes when preview reports file revert unavailable and shows running notice", async () => {
  mocks.previewReset.mockResolvedValueOnce({
    ...emptyPreview,
    canRevertFiles: false,
    unavailableReason: "Not a git repository.",
    isRunning: true,
  });
  const { onClose } = show(9);

  await waitFor(() =>
    expect(screen.getByTestId("reset-revert-unavailable").textContent).toContain("Not a git repository."),
  );
  const checkbox = screen.getByRole("checkbox", { name: "Revert file changes" }) as HTMLInputElement;
  expect(checkbox.checked).toBe(false);
  expect(checkbox.disabled).toBe(true);
  expect(screen.getByTestId("reset-running-notice")).toBeTruthy();

  fireEvent.click(screen.getByTestId("reset-confirm-button"));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(mocks.reset).toHaveBeenCalledWith(9, false, null, "beforeTurn");
});

it("asks before rewinding to edit, with initialPreview without double-fetching", async () => {
  const { onClose, onSuccess } = show(12, {
    mode: "edit",
    initialPreview: changedPreview,
  });
  expect(screen.getByRole("heading", { name: "Rewind to edit?" })).toBeTruthy();
  expect(mocks.previewReset).not.toHaveBeenCalled();
  expect(screen.getByTestId("reset-preview-files").textContent).toContain("plan.json");

  fireEvent.click(screen.getByTestId("reset-confirm-button"));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(mocks.reset).toHaveBeenCalledWith(12, true, null, "beforeTurn");
  expect(onSuccess).toHaveBeenCalledWith({ resetFiles: true });
});

it("surfaces preview overlap and passes preview overlapToken on confirm", async () => {
  mocks.previewReset.mockResolvedValueOnce({
    ...changedPreview,
    overlap: ["src/a.ts", "src/b.ts"],
    overlapToken: "reset:preview-tok",
  });
  const { onClose } = show(9);
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("2 files were changed by another chat or by hand");
  expect(alert.textContent).toContain("src/a.ts");

  fireEvent.click(screen.getByTestId("reset-confirm-button"));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(mocks.reset).toHaveBeenCalledWith(9, true, "reset:preview-tok", "beforeTurn");
});

it("warns about runtime overlap refusals and confirms anyway on second click", async () => {
  mocks.reset.mockRejectedValueOnce(
    'Other changes to these files would be overwritten: ["src/a.ts","b [1].txt"]. Resetting files removes those changes too. Confirm: reset:e:i:n:x',
  );
  const { onClose } = show(9);
  await waitFor(() => expect(screen.queryByTestId("reset-preview-loading")).toBeNull());
  fireEvent.click(screen.getByTestId("reset-confirm-button"));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("2 files were changed by another chat or by hand");
  expect(alert.textContent).toContain("src/a.ts");
  expect(alert.textContent).toContain("b [1].txt");
  expect(onClose).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Undo anyway" }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(mocks.reset).toHaveBeenNthCalledWith(1, 9, true, null, "beforeTurn");
  expect(mocks.reset).toHaveBeenNthCalledWith(2, 9, true, "reset:e:i:n:x", "beforeTurn");
});

it("Cancel after overlap refusal changes nothing, and toggling checkbox drops refusal token", async () => {
  mocks.reset.mockRejectedValueOnce(
    'Other changes to these files would be overwritten: ["a.txt"]. Resetting files removes those changes too. Confirm: reset:shown',
  );
  const { onClose } = show(9);
  await waitFor(() => expect(screen.queryByTestId("reset-preview-loading")).toBeNull());
  fireEvent.click(screen.getByTestId("reset-confirm-button"));
  await screen.findByRole("alert");

  fireEvent.click(screen.getByRole("checkbox", { name: "Revert file changes" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Revert file changes" }));
  fireEvent.click(screen.getByTestId("reset-confirm-button"));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(mocks.reset).toHaveBeenLastCalledWith(9, true, null, "beforeTurn");
});

it("undo-reset (Redo) says restored files go back and confirms an overlap the same way", async () => {
  mocks.reset.mockRejectedValueOnce(
    'Other changes to these files would be overwritten: ["a.txt"]. Undoing the reset removes those changes too. Confirm: undo-reset:t',
  );
  const onClose = vi.fn();
  render(<ResetChatDialog reset={mocks.reset} endSeq={null} filesRestored={3} onClose={onClose} onWarning={vi.fn()} />);
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.getByText(/The 3 files it restored go back to how they were before the reset/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Undo reset" }));
  expect((await screen.findByRole("alert")).textContent).toContain("since the reset");
  fireEvent.click(screen.getByRole("button", { name: "Undo anyway" }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(mocks.reset).toHaveBeenNthCalledWith(2, null, false, "undo-reset:t", undefined);
});

it("reads the paths and token out of an overlap refusal only", () => {
  expect(overlapRefusal('Error: Other changes to these files would be overwritten: ["x.txt"]. Resetting files removes those changes too. Confirm: reset:a:b:c:d')).toEqual({ paths: ["x.txt"], token: "reset:a:b:c:d" });
  expect(overlapRefusal("Files changed during reset. Nothing was reset; try again.")).toBeNull();
  expect(overlapRefusal("Other changes to these files would be overwritten: not json. Confirm: x")).toBeNull();
  expect(overlapRefusal('Other changes to these files would be overwritten: ["x.txt"]. No token here.')).toBeNull();
});

it("keeps format errors in the dialog and surfaces warnings on committed reset", async () => {
  mocks.reset.mockRejectedValueOnce("Unknown transcript format");
  const { onClose } = show(9);
  await waitFor(() => expect(screen.queryByTestId("reset-preview-loading")).toBeNull());
  fireEvent.click(screen.getByTestId("reset-confirm-button"));
  expect((await screen.findByRole("alert")).textContent).toContain("Unknown transcript format");
  expect(onClose).not.toHaveBeenCalled();

  cleanup();
  mocks.reset.mockResolvedValueOnce("Chat reset. Reopen the tab if its history has not refreshed yet.");
  const second = show(null);
  fireEvent.click(screen.getByRole("button", { name: "Undo reset" }));
  await waitFor(() => expect(second.onClose).toHaveBeenCalledOnce());
  expect(second.onWarning).toHaveBeenCalledWith(expect.stringContaining("Chat reset"));
});
