import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudSyncConflict } from "@/lib/api";
import type { CloudSyncConflictPreview } from "@/lib/cloudMirror";

const mocks = vi.hoisted(() => ({
  loadCloudConflictPreview: vi.fn(),
  applyCloudConflictChoices: vi.fn(),
}));

vi.mock("@/lib/cloudMirror", () => ({
  loadCloudConflictPreview: mocks.loadCloudConflictPreview,
  applyCloudConflictChoices: mocks.applyCloudConflictChoices,
}));

const { CloudSyncConflictView, computeLineDiff } = await import("./CloudSyncConflictView");

const conflicts: CloudSyncConflict[] = [
  {
    path: "src/app.ts",
    kind: "modified-both",
    baseEtag: "e0",
    localEtag: "e-local",
    cloudEtag: "e-cloud",
    cloudVersion: "v2",
    detectedAtMs: 1000,
  },
  {
    path: "src/removed.ts",
    kind: "deleted-in-cloud-edited-here",
    baseEtag: "e1",
    localEtag: "e-local-2",
    cloudEtag: null,
    cloudVersion: null,
    detectedAtMs: 1001,
  },
];

beforeEach(() => {
  mocks.loadCloudConflictPreview.mockReset();
  mocks.applyCloudConflictChoices.mockReset();
  mocks.loadCloudConflictPreview.mockImplementation(async (_target: unknown, conflict: CloudSyncConflict): Promise<CloudSyncConflictPreview> => {
    if (conflict.path === "src/app.ts") {
      return {
        path: "src/app.ts",
        kind: "modified-both",
        local: { path: "src/app.ts", exists: true, binary: false, text: "line 1\nlocal change\n", size: 20, etag: "e-local" },
        cloud: { exists: true, binary: false, text: "line 1\ncloud change\n", size: 20, etag: "e-cloud", version: "v2" },
      };
    }
    return {
      path: "src/removed.ts",
      kind: "deleted-in-cloud-edited-here",
      local: { path: "src/removed.ts", exists: true, binary: false, text: "still edited locally\n", size: 21, etag: "e-local-2" },
      cloud: { exists: false, binary: false, text: null, size: 0, etag: null, version: null },
    };
  });
  mocks.applyCloudConflictChoices.mockResolvedValue({ cloudCopies: ["src/app.ts.cloud"], remaining: [] });
});

afterEach(cleanup);

describe("CloudSyncConflictView (PRO-143)", () => {
  it("computes line-by-line diffs between cloud and local text", () => {
    const rows = computeLineDiff("a\ncloud\nc\n", "a\nlocal\nc\n");
    expect(rows.map((r) => [r.kind, r.text])).toEqual([
      ["context", "a"],
      ["removed", "cloud"],
      ["added", "local"],
      ["context", "c"],
    ]);
  });

  it("renders conflicted files, per-file diff, Deleted in the cloud label, and applies choices", async () => {
    const onClose = vi.fn();
    render(<CloudSyncConflictView orgId="org-1" workspaceId="ws-1" conflicts={conflicts} onClose={onClose} />);

    expect(screen.getByText("2 files changed in both places")).toBeTruthy();
    expect(screen.getByText("Sync to this computer paused for these files · everything else is in sync")).toBeTruthy();

    // First file diff loads and shows cloud vs local lines.
    await waitFor(() => {
      const diff = screen.getByTestId("conflict-diff-pane").textContent ?? "";
      expect(diff).toContain("cloud change");
      expect(diff).toContain("local change");
    });

    // Apply button starts disabled until choices are made.
    const applyBtn = screen.getByRole("button", { name: "Apply 0 choices" });
    expect((applyBtn as HTMLButtonElement).disabled).toBe(true);

    // Pick "Keep both" for src/app.ts -> explains `.cloud` copy.
    fireEvent.click(screen.getByRole("button", { name: "Keep both" }));
    expect(screen.getByTestId("conflict-keep-both-note").textContent).toContain("src/app.ts.cloud");
    expect(screen.getByRole("button", { name: "Apply 1 choice" })).toBeTruthy();

    // Switch to deleted-in-cloud file and pick "Keep local".
    fireEvent.click(screen.getByTestId("conflict-file-src/removed.ts"));
    await waitFor(() => {
      expect(screen.getByTestId("conflict-diff-pane").textContent).toContain("Deleted in the cloud, edited here");
      expect(screen.getByTestId("conflict-diff-pane").textContent).toContain("still edited locally");
    });
    fireEvent.click(screen.getByRole("button", { name: "Keep local" }));

    // Apply 2 choices sends both selections and closes once resolved.
    fireEvent.click(screen.getByRole("button", { name: "Apply 2 choices" }));
    await waitFor(() =>
      expect(mocks.applyCloudConflictChoices).toHaveBeenCalledWith(
        { orgId: "org-1", workspaceId: "ws-1" },
        { "src/app.ts": "keep-both", "src/removed.ts": "keep-local" },
      ),
    );
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("defers resolution when Later is clicked", () => {
    const onClose = vi.fn();
    render(<CloudSyncConflictView orgId="org-1" workspaceId="ws-1" conflicts={conflicts} onClose={onClose} />);
    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mocks.applyCloudConflictChoices).not.toHaveBeenCalled();
  });

  it("hides Keep both for deletion conflicts and clears loading when returning to a cached preview", async () => {
    let resolveRemoved!: (preview: CloudSyncConflictPreview) => void;
    mocks.loadCloudConflictPreview.mockImplementation(async (_target: unknown, conflict: CloudSyncConflict) => {
      if (conflict.path === "src/app.ts") {
        return {
          path: "src/app.ts",
          kind: "modified-both",
          local: { path: "src/app.ts", exists: true, binary: false, text: "line 1\nlocal\n", size: 13, etag: "e-local" },
          cloud: { exists: true, binary: false, text: "line 1\ncloud\n", size: 13, etag: "e-cloud", version: "v2" },
        };
      }
      return new Promise<CloudSyncConflictPreview>((resolve) => {
        resolveRemoved = resolve;
      });
    });

    render(<CloudSyncConflictView orgId="org-1" workspaceId="ws-1" conflicts={conflicts} onClose={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("conflict-diff-pane").textContent).toContain("local"));
    expect(screen.getByRole("button", { name: "Keep both" })).toBeTruthy();

    // Switch to deletion conflict: Keep both is hidden and preview is loading.
    fireEvent.click(screen.getByTestId("conflict-file-src/removed.ts"));
    expect(screen.queryByRole("button", { name: "Keep both" })).toBeNull();
    expect(screen.getByRole("button", { name: "Delete local" })).toBeTruthy();
    expect(screen.getByText(/Loading diff/)).toBeTruthy();

    // Switch back to already-cached src/app.ts before src/removed.ts finishes loading: spinner must clear.
    fireEvent.click(screen.getByTestId("conflict-file-src/app.ts"));
    await waitFor(() => expect(screen.queryByText(/Loading diff/)).toBeNull());
    expect(screen.getByTestId("conflict-diff-pane").textContent).toContain("local");

    resolveRemoved({
      path: "src/removed.ts",
      kind: "deleted-in-cloud-edited-here",
      local: { path: "src/removed.ts", exists: true, binary: false, text: "still here\n", size: 11, etag: "e-local-2" },
      cloud: { exists: false, binary: false, text: null, size: 0, etag: null, version: null },
    });
  });
});
