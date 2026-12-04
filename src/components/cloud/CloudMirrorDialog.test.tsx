import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudMirrorState } from "@/lib/cloudMirror";

const mocks = vi.hoisted(() => ({
  state: null as unknown as CloudMirrorState,
  loadCloudMirror: vi.fn(),
  setCloudMirrorEnabled: vi.fn(),
  resolveCloudMirror: vi.fn(),
  syncCloudMirrorNow: vi.fn(),
  restartCloudMirrorSync: vi.fn(),
  openPath: vi.fn(),
}));

vi.mock("@/lib/cloudMirror", () => ({
  useCloudMirror: () => mocks.state,
  loadCloudMirror: mocks.loadCloudMirror,
  setCloudMirrorEnabled: mocks.setCloudMirrorEnabled,
  resolveCloudMirror: mocks.resolveCloudMirror,
  syncCloudMirrorNow: mocks.syncCloudMirrorNow,
  restartCloudMirrorSync: mocks.restartCloudMirrorSync,
}));
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  fs: { openPath: mocks.openPath },
}));

const { CloudMirrorChip, CloudMirrorDialog } = await import("./CloudMirrorDialog");

const ROOT = "/Users/someone/.raccoon/cloud-mirrors/org-1/ws-1/files";
const base: CloudMirrorState = {
  phase: "off",
  mode: "two-way",
  root: ROOT,
  revision: null,
  progress: null,
  diverged: [],
  divergedTotal: 0,
  conflicts: [],
  pendingUploads: 0,
  error: null,
  skipped: null,
};
const revision = {
  manifestId: "m1",
  atMs: Date.UTC(2026, 9, 3, 12, 0),
  files: 12,
  bytes: 3 * 1024 * 1024,
  repositories: [{ repo: ".", branch: "main", head: "abcdef1234567890" }],
};
const request = { orgId: "org-1", workspaceId: "ws-1", workspaceName: "Fix login" };
const target = { orgId: "org-1", workspaceId: "ws-1" };

const show = (state: Partial<CloudMirrorState>) => {
  mocks.state = { ...base, ...state };
  return render(<CloudMirrorDialog request={request} onClose={() => {}} />);
};

beforeEach(() => {
  for (const mock of [
    mocks.loadCloudMirror,
    mocks.setCloudMirrorEnabled,
    mocks.resolveCloudMirror,
    mocks.syncCloudMirrorNow,
    mocks.restartCloudMirrorSync,
    mocks.openPath,
  ]) {
    mock.mockReset();
  }
  mocks.loadCloudMirror.mockResolvedValue(base);
  mocks.setCloudMirrorEnabled.mockResolvedValue(undefined);
  mocks.resolveCloudMirror.mockResolvedValue(null);
  mocks.syncCloudMirrorNow.mockResolvedValue(undefined);
  mocks.restartCloudMirrorSync.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe("the local mirror dialog", () => {
  it("is off until the person turns it on, and explains sync and safety boundaries", async () => {
    show({ phase: "off" });
    const dialog = screen.getByTestId("cloud-mirror-dialog");
    expect(dialog.textContent).toContain("local saves sync back to the cloud workspace");
    expect(dialog.textContent).toContain("Viewers receive a one-way copy only");
    expect(dialog.textContent).toContain("not a backup");
    expect(screen.getByTestId("cloud-mirror-state").textContent).toBe("Off");
    expect(mocks.setCloudMirrorEnabled).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Turn on for this computer" }));
    await waitFor(() => expect(mocks.setCloudMirrorEnabled).toHaveBeenCalledWith(target, true));
  });

  it("shows preparing, in-sync, view-only, retry on failure, and restart sync states", async () => {
    show({ phase: "queued" });
    expect(screen.getByTestId("cloud-mirror-state").textContent).toBe("Preparing to sync files…");
    cleanup();

    show({ phase: "synced", mode: "two-way", revision });
    expect(screen.getByTestId("cloud-mirror-state").textContent).toBe("Sync to this computer · In sync");
    expect(screen.getByTestId("cloud-mirror-synced-note").textContent).toContain("File changes synced to this computer");
    expect(screen.queryByTestId("cloud-mirror-view-only")).toBeNull();
    const shown = screen.getByTestId("cloud-mirror-revision").textContent ?? "";
    expect(shown).toContain("12 files");
    expect(shown).toContain("3.0 MB");
    expect(shown).toContain("main at abcdef1");
    expect(shown).toContain("uncommitted files");
    expect(screen.getByText(ROOT)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Restart sync/i }));
    await waitFor(() => expect(mocks.restartCloudMirrorSync).toHaveBeenCalledWith(target));
    cleanup();

    show({ phase: "synced", mode: "one-way", revision });
    expect(screen.getByTestId("cloud-mirror-state").textContent).toBe("File changes synced to this computer");
    expect(screen.getByTestId("cloud-mirror-view-only").textContent).toBe("One-way (view only)");
    cleanup();

    show({ phase: "failed", error: "the connection closed", revision });
    expect(screen.getByTestId("cloud-mirror-state").textContent).toBe("Sync failed");
    expect(screen.getByRole("alert").textContent).toBe("the connection closed");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(mocks.syncCloudMirrorNow).toHaveBeenCalledWith(target));
  });

  it("keeps the last successful revision on screen while paused, failed or diverged", () => {
    for (const state of [
      { phase: "paused" as const, pendingUploads: 2 },
      { phase: "failed" as const, error: "the connection closed" },
      { phase: "diverged" as const, diverged: [{ path: "a.ts", reason: "modified" as const }], divergedTotal: 1 },
    ]) {
      show({ ...state, revision });
      expect(screen.getByTestId("cloud-mirror-revision").textContent).toContain("12 files");
      cleanup();
    }
    show({ phase: "paused", pendingUploads: 2, revision });
    expect(screen.getByTestId("cloud-mirror-dialog").textContent).toContain("never starts a stopped workspace");
    expect(screen.getByTestId("cloud-mirror-state").textContent).toContain("2 local edits queued");
  });

  it("resolves a divergence only by the person's choice", async () => {
    mocks.resolveCloudMirror.mockResolvedValue("/Users/someone/.raccoon/cloud-mirrors/org-1/ws-1/exports/1");
    show({
      phase: "diverged",
      mode: "one-way",
      revision,
      diverged: [
        { path: "src/a.ts", reason: "modified" },
        { path: "b.ts", reason: "deleted" },
        { path: "c.ts", reason: "in-the-way" },
      ],
      divergedTotal: 5,
    });
    const panel = screen.getByTestId("cloud-mirror-diverged");
    expect(panel.textContent).toContain("nothing here was overwritten or sent to the workspace");
    expect(panel.textContent).toContain("src/a.ts");
    expect(panel.textContent).toContain("edited here");
    expect(panel.textContent).toContain("deleted here");
    expect(panel.textContent).toContain("and 2 more");
    expect(mocks.resolveCloudMirror).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Keep a copy, then use the workspace's files" }));
    await waitFor(() => expect(mocks.resolveCloudMirror).toHaveBeenCalledWith(target, "export"));
    await waitFor(() => expect(screen.getByTestId("cloud-mirror-exported").textContent).toContain("exports/1"));
    fireEvent.click(screen.getByRole("button", { name: "Discard my changes" }));
    expect(mocks.resolveCloudMirror).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(mocks.resolveCloudMirror).toHaveBeenCalledWith(target, "discard"));
  });

  it("turning off keeps the files; removing them is a separate, confirmed step", async () => {
    show({ phase: "synced", revision });
    fireEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(mocks.setCloudMirrorEnabled).toHaveBeenCalledWith(target, false));
    fireEvent.click(screen.getByRole("button", { name: "Remove local copy…" }));
    expect(mocks.setCloudMirrorEnabled).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Remove the local copy" }));
    await waitFor(() => expect(mocks.setCloudMirrorEnabled).toHaveBeenCalledWith(target, false, { removeFiles: true }));
  });

  it("says what was left out and why a runtime cannot be mirrored", () => {
    show({
      phase: "synced",
      revision,
      skipped: { secret: 2, toolConfig: 3, gitDirectory: 5, collision: 1, tooLong: 0, invalid: 1, excluded: 0, symlink: 1, unsupported: 1, tooLarge: 0 },
    });
    const text = screen.getByTestId("cloud-mirror-dialog").textContent ?? "";
    expect(text).toContain("Not mirrored: 2 secret files, 3 tool settings that run commands (agent, editor and Git hook configuration), 5 inside a folder Git would treat as a repository");
    expect(text).toContain("1 whose name is taken by another file on this disk, 1 link, 2 other.");
    expect(text).toContain("treat them like a download");
    expect(text).toContain("may still build or index it, which runs the workspace's code on this computer");
    expect(text).toContain("files you edited in it are kept aside");
    expect(text).toContain("cannot be opened as a project or used by an agent here");
    expect(text).toContain("removed from this computer if you lose access to the workspace, sign out, or the workspace is deleted");
    cleanup();
    show({ phase: "unsupported" });
    expect(screen.getByTestId("cloud-mirror-state").textContent).toContain("too old for a mirror");
  });
});

describe("the mirror chip in the session header", () => {
  it("is absent while off and shows sync state or view-only indicator otherwise", () => {
    mocks.state = { ...base, phase: "off" };
    const { container } = render(<CloudMirrorChip orgId="org-1" workspaceId="ws-1" onOpen={() => {}} />);
    expect(container.textContent).toBe("");
    cleanup();

    mocks.state = { ...base, phase: "queued" };
    render(<CloudMirrorChip orgId="org-1" workspaceId="ws-1" onOpen={() => {}} />);
    expect(screen.getByTestId("cloud-mirror-chip").textContent).toBe("Preparing to sync files…");
    cleanup();

    mocks.state = { ...base, phase: "synced", mode: "two-way", revision };
    render(<CloudMirrorChip orgId="org-1" workspaceId="ws-1" onOpen={() => {}} />);
    const chip = screen.getByTestId("cloud-mirror-chip");
    expect(chip.textContent).toBe("Sync to this computer · In sync");
    expect(chip.getAttribute("title")).toContain("File changes synced to this computer");
    expect(chip.getAttribute("title")).toContain("not a backup");
    cleanup();

    mocks.state = { ...base, phase: "synced", mode: "one-way", revision };
    render(<CloudMirrorChip orgId="org-1" workspaceId="ws-1" onOpen={() => {}} />);
    expect(screen.getByTestId("cloud-mirror-chip").textContent).toBe("One-way (view only)");
    cleanup();

    mocks.state = { ...base, phase: "failed", error: "boom" };
    render(<CloudMirrorChip orgId="org-1" workspaceId="ws-1" onOpen={() => {}} />);
    expect(screen.getByTestId("cloud-mirror-chip").textContent).toBe("Sync failed");
    cleanup();

    mocks.state = {
      ...base,
      phase: "conflicts",
      conflicts: [{ path: "a.ts", kind: "modified-both", baseEtag: "e0", localEtag: "e1", cloudEtag: "e2", cloudVersion: "v2", detectedAtMs: 1 }],
    };
    render(<CloudMirrorChip orgId="org-1" workspaceId="ws-1" onOpen={() => {}} />);
    expect(screen.getByTestId("cloud-mirror-chip").textContent).toBe("1 sync conflict");
  });

  it("shows paused-for-conflicts banner in the dialog when conflicts exist", () => {
    show({
      phase: "conflicts",
      revision,
      conflicts: [
        { path: "a.ts", kind: "modified-both", baseEtag: "e0", localEtag: "e1", cloudEtag: "e2", cloudVersion: "v2", detectedAtMs: 1 },
        { path: "b.ts", kind: "deleted-in-cloud-edited-here", baseEtag: "e0", localEtag: "e3", cloudEtag: null, cloudVersion: null, detectedAtMs: 2 },
      ],
    });
    expect(screen.getByTestId("cloud-mirror-state").textContent).toBe("Sync to this computer paused for these files · everything else is in sync");
    expect(screen.getByTestId("cloud-mirror-conflicts-banner").textContent).toContain("2 files changed in both places");
    expect(screen.getByRole("button", { name: "Resolve conflicts" })).toBeTruthy();
  });
});
