import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/types/session";

const mocks = vi.hoisted(() => ({
  updateProject: vi.fn(),
  fixErrorsInstructions: "",
}));

vi.mock("@/lib/sessions", () => ({
  updateProject: (...args: unknown[]) => mocks.updateProject(...args),
  useSessionStore: () => ({ projects: [], sessions: [], workspaces: {} }),
}));

vi.mock("@/lib/prefs", () => ({
  usePrefs: () => ({ fixErrorsInstructions: mocks.fixErrorsInstructions }),
}));

const { RepositoryPromptsSection } = await import("./RepositoryPromptsSection");

const baseProject: Project = {
  path: "/repos/terminalx",
  name: "terminalx",
  kind: "git",
  repositorySettings: {
    filesToCopy: [".env"],
    prompts: {
      general: "Use pnpm and keep edits minimal.",
    },
  },
};

beforeEach(() => {
  mocks.updateProject.mockReset().mockResolvedValue(baseProject);
  mocks.fixErrorsInstructions = "Personal CI note.";
});

afterEach(cleanup);

describe("RepositoryPromptsSection (PRO-181)", () => {
  it("lists all six prompts, marks edited ones, previews final text, and saves edits", async () => {
    render(<RepositoryPromptsSection project={baseProject} />);

    const list = screen.getByRole("list", { name: "Action prompts" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(6);

    const generalRow = list.querySelector('[data-prompt-row="general"]') as HTMLElement;
    expect(within(generalRow).getByText("Edited")).toBeTruthy();
    const reviewRow = list.querySelector('[data-prompt-row="review"]') as HTMLElement;
    expect(within(reviewRow).queryByText("Edited")).toBeNull();

    // Inline Preview of final composed prompt for Fix failing checks (includes personal layer).
    fireEvent.click(screen.getByRole("button", { name: "Preview final prompt for Fix failing checks" }));
    const fixPreview = screen.getByTestId("prompt-preview-fixChecks");
    expect(fixPreview.textContent).toContain("What the agent receives");
    expect(fixPreview.textContent).toContain("Personal CI note.");

    // Edit Review prompt and preview inside dialog before saving.
    fireEvent.click(screen.getByRole("button", { name: "Edit Review" }));
    const textarea = screen.getByLabelText("Project instructions");
    fireEvent.change(textarea, { target: { value: "Verify SQL migrations are reversible." } });
    fireEvent.click(screen.getByRole("button", { name: "Preview final prompt" }));
    expect(screen.getByTestId("dialog-prompt-preview").textContent).toContain("Verify SQL migrations are reversible.");

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mocks.updateProject).toHaveBeenCalledWith("/repos/terminalx", {
        repositorySettings: {
          filesToCopy: [".env"],
          prompts: {
            general: "Use pnpm and keep edits minimal.",
            review: "Verify SQL migrations are reversible.",
          },
        },
      }),
    );
  });

  it("resets an edited prompt back to default", async () => {
    render(<RepositoryPromptsSection project={baseProject} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit General instructions" }));
    fireEvent.click(screen.getByRole("button", { name: "Reset to default" }));
    await waitFor(() =>
      expect(mocks.updateProject).toHaveBeenCalledWith("/repos/terminalx", {
        repositorySettings: {
          filesToCopy: [".env"],
          prompts: {
            general: null,
          },
        },
      }),
    );
  });
});
