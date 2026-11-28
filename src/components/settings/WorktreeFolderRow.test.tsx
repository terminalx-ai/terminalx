import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorktreeFolderRow } from "./WorktreeFolderRow";

const mocks = vi.hoisted(() => ({
  openDialog: vi.fn(),
  resolve: vi.fn(),
  write: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (...args: unknown[]) => mocks.openDialog(...args),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("@/lib/configuration", () => ({
  configuration: {
    resolve: (...args: unknown[]) => mocks.resolve(...args),
    write: (...args: unknown[]) => mocks.write(...args),
  },
}));

beforeEach(() => {
  mocks.openDialog.mockReset();
  mocks.resolve.mockReset().mockResolvedValue({
    registry: [],
    warnings: [],
    trust: null,
    values: {
      worktreeDir: {
        value: ".raccoon/worktrees",
        source: "defaults",
        locked: false,
        redacted: false,
        layers: [{ layer: "defaults", value: ".raccoon/worktrees", redacted: false }],
      },
    },
  });
  mocks.write.mockReset().mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("WorktreeFolderRow", () => {
  it("shows the default folder with Reset disabled and lets Browse choose a new folder", async () => {
    render(<WorktreeFolderRow />);
    await waitFor(() => expect(screen.getByTestId("worktree-folder-value").textContent).toBe(".raccoon/worktrees"));
    expect((screen.getByRole("button", { name: "Reset" }) as HTMLButtonElement).disabled).toBe(true);

    mocks.openDialog.mockResolvedValue("/Users/dev/worktrees");
    mocks.resolve.mockResolvedValueOnce({
      registry: [],
      warnings: [],
      trust: null,
      values: {
        worktreeDir: {
          value: "/Users/dev/worktrees",
          source: "user",
          locked: false,
          redacted: false,
          layers: [
            { layer: "defaults", value: ".raccoon/worktrees", redacted: false },
            { layer: "user", value: "/Users/dev/worktrees", redacted: false },
          ],
        },
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledWith(null, "user", "worktreeDir", "/Users/dev/worktrees"));
    await waitFor(() => expect(screen.getByTestId("worktree-folder-value").textContent).toBe("~/worktrees"));
    expect(screen.getByTestId("worktree-folder-value").getAttribute("title")).toBe("/Users/dev/worktrees");
    expect((screen.getByRole("button", { name: "Reset" }) as HTMLButtonElement).disabled).toBe(false);

    mocks.resolve.mockResolvedValueOnce({
      registry: [],
      warnings: [],
      trust: null,
      values: {
        worktreeDir: {
          value: ".raccoon/worktrees",
          source: "defaults",
          locked: false,
          redacted: false,
          layers: [{ layer: "defaults", value: ".raccoon/worktrees", redacted: false }],
        },
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledWith(null, "user", "worktreeDir", null));
    await waitFor(() => expect(screen.getByTestId("worktree-folder-value").textContent).toBe(".raccoon/worktrees"));
  });

  it("reports validation errors returned by native code", async () => {
    mocks.openDialog.mockResolvedValue("/");
    mocks.write.mockRejectedValue(new Error("Worktree folder cannot be the filesystem root."));
    render(<WorktreeFolderRow />);
    await waitFor(() => expect((screen.getByRole("button", { name: "Browse…" }) as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(screen.getByRole("button", { name: "Browse…" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("filesystem root");
  });
});
