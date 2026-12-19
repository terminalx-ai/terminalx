import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectContextFiles, type ProjectContextFile } from "./ProjectContextFiles";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  readText: vi.fn(),
  openFile: vi.fn(),
  revealItemInDir: vi.fn(),
}));

vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  invoke: mocks.invoke,
  fs: {
    ...(await original<typeof import("@/lib/api")>()).fs,
    readText: mocks.readText,
  },
}));

vi.mock("@/lib/editors", () => ({
  openFile: mocks.openFile,
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  revealItemInDir: mocks.revealItemInDir,
}));

const sampleFiles: ProjectContextFile[] = [
  {
    path: "/repos/web/DESIGN.md",
    relativePath: "DESIGN.md",
    filename: "DESIGN.md",
    kind: "design",
    exists: true,
    byteSize: 2048,
    title: "Design System",
    preview: "Warm neutral surfaces and crisp hairline borders.",
  },
  {
    path: "/repos/web/CLAUDE.md",
    relativePath: "CLAUDE.md",
    filename: "CLAUDE.md",
    kind: "claude",
    exists: true,
    byteSize: 1024,
    title: "Claude Guide",
    preview: "Run cargo test and vitest before committing.",
  },
  {
    path: "/repos/web/AGENTS.md",
    relativePath: "AGENTS.md",
    filename: "AGENTS.md",
    kind: "agents",
    exists: true,
    byteSize: 512,
    title: "Agent Instructions",
  },
];

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.readText.mockReset();
  mocks.openFile.mockReset();
  mocks.revealItemInDir.mockReset();
});

afterEach(cleanup);

describe("ProjectContextFiles", () => {
  it("renders nothing when no context files are discovered", async () => {
    mocks.invoke.mockResolvedValue([]);
    render(<ProjectContextFiles path="/repos/empty" />);
    await waitFor(() =>
      expect(mocks.invoke).toHaveBeenCalledWith("project_context_files", {
        projectPath: "/repos/empty",
      }),
    );
    expect(screen.queryByTestId("project-context-files")).toBeNull();
  });

  it("displays recognized DESIGN.md, CLAUDE.md, and AGENTS.md files and opens them on click", async () => {
    mocks.invoke.mockResolvedValue(sampleFiles);
    mocks.readText.mockResolvedValue({
      content: "# Design System\n\nUse semantic color tokens.",
      mtime: 1,
      truncated: false,
    });

    render(<ProjectContextFiles path="/repos/web" />);

    const section = await screen.findByTestId("project-context-files");
    expect(section).toBeTruthy();
    expect(screen.getByText("DESIGN.md")).toBeTruthy();
    expect(screen.getByText("Design system")).toBeTruthy();
    expect(screen.getByText("CLAUDE.md")).toBeTruthy();
    expect(screen.getByText("AGENTS.md")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /DESIGN\.md/i }));

    expect(mocks.openFile).toHaveBeenCalledWith(
      "checkout:/repos/web",
      "/repos/web",
      "DESIGN.md",
      undefined,
      "/repos/web",
    );
    await waitFor(() =>
      expect(mocks.readText).toHaveBeenCalledWith("/repos/web/DESIGN.md"),
    );
    expect(await screen.findByText(/Use semantic color tokens\./)).toBeTruthy();

    // Switching to Source view renders raw markdown source.
    fireEvent.click(screen.getByRole("button", { name: "Source" }));
    expect(screen.getByText(/# Design System/)).toBeTruthy();
  });
});
