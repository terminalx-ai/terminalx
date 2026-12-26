import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OutsideCodeInFolder } from "@/lib/configuration";

const state = vi.hoisted(() => ({ look: vi.fn(), review: vi.fn() }));
vi.mock("@/lib/configuration", () => ({ configuration: { outsideCodeInFolder: state.look, outsideCodeReview: state.review } }));

import { FolderCodeNotice } from "@/components/session/FolderCodeNotice";

const found: OutsideCodeInFolder = { from: "sam/app", branch: "fix-parser", commit: "abc", takenIn: false };
afterEach(cleanup);
beforeEach(() => { state.look.mockReset().mockResolvedValue(found); state.review.mockReset().mockResolvedValue(true); });

it("says what is off, and goes once the person said yes", async () => {
  render(<FolderCodeNotice sessionId="s" moved="1" />);
  expect((await screen.findByRole("note")).textContent).toContain("This folder is on fix-parser, code from sam/app. The project's Claude and Codex settings are off here. Git hooks are off for the agent here.");
  state.look.mockResolvedValue(null);
  fireEvent.click(screen.getByRole("button", { name: "Use them on this branch" }));
  expect(state.review).toHaveBeenCalledWith("s");
  await waitFor(() => expect(screen.queryByRole("note")).toBeNull());
});

it("says where to set the base branch, where the branch itself is not the other repository's", async () => {
  const { unmount } = render(<FolderCodeNotice sessionId="s" moved="1" />);
  expect((await screen.findByRole("note")).textContent).not.toContain("base branch");
  unmount();
  state.look.mockResolvedValue({ ...found, branch: "develop", takenIn: true });
  render(<FolderCodeNotice sessionId="s" moved="1" />);
  const said = (await screen.findByRole("note")).textContent;
  expect(said).toContain("This folder is on develop, which holds code from sam/app.");
  expect(said).toContain("set it as the project's base branch in Settings");
});

it("stays when the person said no, and says why a yes was not taken", async () => {
  state.review.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("The branch moved while you were looking. Look at it again."));
  render(<FolderCodeNotice sessionId="s" moved="1" />);
  const button = () => screen.getByRole<HTMLButtonElement>("button", { name: "Use them on this branch" });
  await screen.findByRole("note");
  fireEvent.click(button());
  await waitFor(() => expect(button().disabled).toBe(false));
  fireEvent.click(button());
  expect((await screen.findByRole("alert")).textContent).toContain("The branch moved");
});

it("asks the folder again as the session moves and as the window comes back", async () => {
  state.look.mockResolvedValue(null);
  const { rerender } = render(<FolderCodeNotice sessionId="s" moved="1" />);
  await waitFor(() => expect(state.look).toHaveBeenCalledTimes(1));
  rerender(<FolderCodeNotice sessionId="s" moved="2" />);
  await waitFor(() => expect(state.look).toHaveBeenCalledTimes(2));
  state.look.mockResolvedValue(found);
  act(() => { window.dispatchEvent(new Event("focus")); });
  expect(await screen.findByRole("note")).toBeTruthy();
});
