import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloneProgress } from "@/lib/projectStart";
import type { Project } from "@/types/session";

const mocks = vi.hoisted(() => ({
  attachProject: vi.fn(),
  openLocalProject: vi.fn(),
  chooseProjectsDir: vi.fn(),
  defaults: vi.fn(),
  clone: vi.fn(),
  cancelClone: vi.fn(),
  onCloneProgress: vi.fn(),
  create: vi.fn(),
}));

vi.mock("@/lib/projectStart", () => ({
  DEFAULT_TEMPLATE: "empty",
  attachProject: mocks.attachProject,
  openLocalProject: mocks.openLocalProject,
  chooseProjectsDir: mocks.chooseProjectsDir,
  startFailure: (cause: unknown) =>
    cause && typeof cause === "object" && "code" in cause && "message" in cause
      ? { code: String((cause as { code: unknown }).code), message: String((cause as { message: unknown }).message) }
      : { code: "failed", message: cause instanceof Error ? cause.message : String(cause) },
  projectStart: {
    defaults: mocks.defaults,
    clone: mocks.clone,
    cancelClone: mocks.cancelClone,
    onCloneProgress: mocks.onCloneProgress,
    create: mocks.create,
  },
}));

vi.mock("@/lib/prefs", () => ({
  usePrefs: () => ({ projectsDir: "/code" }),
  setPrefs: vi.fn(),
}));

import { AddProjectDialog } from "./AddProjectDialog";

const project: Project = {
  path: "/code/demo",
  name: "demo",
  kind: "git",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.defaults.mockResolvedValue({ projectsDir: "/code", suggestedName: "new-app" });
  mocks.attachProject.mockResolvedValue(project);
  mocks.openLocalProject.mockResolvedValue(project);
  mocks.clone.mockResolvedValue({ path: "/code/demo", existing: false });
  mocks.cancelClone.mockResolvedValue(undefined);
  mocks.onCloneProgress.mockResolvedValue(() => {});
  mocks.create.mockResolvedValue("/code/demo");
});

afterEach(cleanup);

describe("AddProjectDialog", () => {
  it("renders a centered rounded-[24px] Onyx dialog with text-sm labels and pill buttons", () => {
    render(<AddProjectDialog open onOpenChange={vi.fn()} />);
    const dialog = screen.getByTestId("add-project-dialog");
    expect(dialog.className).toContain("rounded-[24px]");
    const label = screen.getByText("Folder path");
    expect(label.className).toContain("text-sm");
    expect(screen.getByRole("button", { name: "Add project" }).className).toContain("rounded-full");
    expect(screen.getByRole("button", { name: "Cancel" }).className).toContain("rounded-full");
  });

  it("attaches a local folder path on submit", async () => {
    const onOpenChange = vi.fn();
    const onAdded = vi.fn();
    render(<AddProjectDialog open onOpenChange={onOpenChange} onAdded={onAdded} />);

    fireEvent.change(screen.getByLabelText("Folder path"), { target: { value: "/code/demo" } });
    fireEvent.click(screen.getByRole("button", { name: "Add project" }));

    await waitFor(() => expect(mocks.attachProject).toHaveBeenCalledWith("/code/demo"));
    expect(onAdded).toHaveBeenCalledWith(project);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("creates a new project in the chosen parent directory", async () => {
    const onOpenChange = vi.fn();
    render(<AddProjectDialog open onOpenChange={onOpenChange} initialMode="create" />);

    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "demo" } });
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(mocks.create).toHaveBeenCalledWith("/code", "demo", "empty"));
    expect(mocks.attachProject).toHaveBeenCalledWith("/code/demo");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("shows clone progress and lets the user cancel an in-flight clone", async () => {
    let progressCb: ((progress: CloneProgress) => void) | null = null;
    const unlisten = vi.fn();
    mocks.onCloneProgress.mockImplementation(async (_id: string, cb: (progress: CloneProgress) => void) => {
      progressCb = cb;
      return unlisten;
    });
    let rejectClone!: (err: unknown) => void;
    let activeId = "";
    mocks.clone.mockImplementation((id: string) => {
      activeId = id;
      return new Promise((_resolve, reject) => {
        rejectClone = reject;
      });
    });

    render(<AddProjectDialog open onOpenChange={vi.fn()} initialMode="clone" />);
    fireEvent.change(screen.getByLabelText("Repository URL"), { target: { value: "NVIDIA/NOCA" } });
    fireEvent.click(screen.getByRole("button", { name: "Clone & open" }));

    await waitFor(() => expect(screen.getByTestId("add-project-clone-progress")).toBeTruthy());
    expect(activeId).toBeTruthy();

    act(() => progressCb?.({ id: activeId, stage: "Receiving objects", percent: 62 }));
    expect(screen.getByTestId("add-project-clone-progress").textContent).toContain("Receiving objects");
    expect(screen.getByTestId("add-project-clone-progress").textContent).toContain("62%");

    fireEvent.click(screen.getByRole("button", { name: "Cancel clone" }));
    expect(mocks.cancelClone).toHaveBeenCalledWith(activeId);

    await act(async () => rejectClone({ code: "canceled", message: "The clone was canceled." }));
    expect(await screen.findByText(/Clone canceled/)).toBeTruthy();
    expect(unlisten).toHaveBeenCalled();
    expect(mocks.attachProject).not.toHaveBeenCalled();
  });

  it("cancels an in-flight clone when the dialog unmounts", async () => {
    let activeId = "";
    mocks.clone.mockImplementation((id: string) => {
      activeId = id;
      return new Promise(() => {});
    });

    const { unmount } = render(<AddProjectDialog open onOpenChange={vi.fn()} initialMode="clone" />);
    fireEvent.change(screen.getByLabelText("Repository URL"), { target: { value: "NVIDIA/NOCA" } });
    fireEvent.click(screen.getByRole("button", { name: "Clone & open" }));

    await waitFor(() => expect(activeId).toBeTruthy());
    unmount();
    expect(mocks.cancelClone).toHaveBeenCalledWith(activeId);
  });

  it("cancels and ignores a racing clone completion when the dialog closes", async () => {
    let resolveClone!: (value: { path: string; existing: boolean }) => void;
    let activeId = "";
    mocks.clone.mockImplementation((id: string) => {
      activeId = id;
      return new Promise((resolve) => {
        resolveClone = resolve;
      });
    });

    const onOpenChange = vi.fn();
    const { rerender } = render(<AddProjectDialog open onOpenChange={onOpenChange} initialMode="clone" />);
    fireEvent.change(screen.getByLabelText("Repository URL"), { target: { value: "NVIDIA/NOCA" } });
    fireEvent.click(screen.getByRole("button", { name: "Clone & open" }));

    await waitFor(() => expect(activeId).toBeTruthy());
    rerender(<AddProjectDialog open={false} onOpenChange={onOpenChange} initialMode="clone" />);
    expect(mocks.cancelClone).toHaveBeenCalledWith(activeId);

    await act(async () => resolveClone({ path: "/code/NOCA", existing: false }));
    expect(mocks.attachProject).not.toHaveBeenCalled();
  });
});
