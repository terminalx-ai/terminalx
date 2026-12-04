import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/types/session";

const mocks = vi.hoisted(() => ({
  attachProject: vi.fn(),
  openLocalProject: vi.fn(),
  chooseProjectsDir: vi.fn(),
  defaults: vi.fn(),
  clone: vi.fn(),
  create: vi.fn(),
}));

vi.mock("@/lib/projectStart", () => ({
  DEFAULT_TEMPLATE: "empty",
  attachProject: mocks.attachProject,
  openLocalProject: mocks.openLocalProject,
  chooseProjectsDir: mocks.chooseProjectsDir,
  startFailure: (cause: unknown) => ({ code: "failed", message: cause instanceof Error ? cause.message : String(cause) }),
  projectStart: {
    defaults: mocks.defaults,
    clone: mocks.clone,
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
});
