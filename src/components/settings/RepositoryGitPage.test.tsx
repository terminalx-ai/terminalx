import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Project } from "@/types/session";

const mocks = vi.hoisted(() => ({
  listBranches: vi.fn(),
  listRemotes: vi.fn(),
  workStatus: vi.fn(),
  updateProject: vi.fn(),
  resolve: vi.fn(),
  files: vi.fn(),
  write: vi.fn(),
  githubIdentity: { repo: "procyonlabs/terminalx", login: "paresh" } as { repo: string; login?: string } | null,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("@/lib/api", () => ({
  api: {
    listBranches: (...args: unknown[]) => mocks.listBranches(...args),
    listRemotes: (...args: unknown[]) => mocks.listRemotes(...args),
    workStatus: (...args: unknown[]) => mocks.workStatus(...args),
  },
  errorMessage: (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
}));

vi.mock("@/lib/sessions", () => ({
  updateProject: (...args: unknown[]) => mocks.updateProject(...args),
  useSessionStore: () => ({ projects: [], sessions: [], workspaces: {} }),
}));

vi.mock("@/lib/configuration", () => ({
  configuration: {
    resolve: (...args: unknown[]) => mocks.resolve(...args),
    files: (...args: unknown[]) => mocks.files(...args),
    write: (...args: unknown[]) => mocks.write(...args),
  },
  layerLabels: {
    defaults: "Default",
    user: "User",
    repositoryShared: "Repository shared",
    repositoryLocal: "Repository local",
    managed: "Managed",
  },
}));

vi.mock("@/lib/githubIdentity", () => ({
  useGithubIdentity: () => mocks.githubIdentity,
}));

const { RepositoryGitPage } = await import("./RepositoryGitPage");

const project: Project = {
  path: "/repos/terminalx",
  name: "terminalx",
  kind: "git",
  repositorySettings: { filesToCopy: [".env"] },
};

beforeEach(() => {
  mocks.listBranches.mockReset().mockResolvedValue([
    { name: "origin/main", current: false, remote: true },
    { name: "origin/develop", current: false, remote: true },
    { name: "develop", current: false, remote: false },
  ]);
  mocks.listRemotes.mockReset().mockResolvedValue(["origin", "upstream"]);
  mocks.workStatus.mockReset().mockResolvedValue({ defaultBranch: "main" });
  mocks.updateProject.mockReset().mockResolvedValue(project);
  mocks.files.mockReset().mockResolvedValue([]);
  mocks.write.mockReset().mockResolvedValue(undefined);
  mocks.resolve.mockReset().mockResolvedValue({
    registry: [],
    warnings: [],
    trust: null,
    values: {
      branchPrefix: {
        value: "raccoon/",
        source: "defaults",
        locked: false,
        redacted: false,
        layers: [{ layer: "defaults", value: "raccoon/", redacted: false }],
      },
      removeWorkspaceBehavior: {
        value: "ask",
        source: "defaults",
        locked: false,
        redacted: false,
        layers: [{ layer: "defaults", value: "ask", redacted: false }],
      },
    },
  });
});

afterEach(cleanup);

describe("RepositoryGitPage (PRO-181 & PRO-202)", () => {
  it("lets the user pick a default base branch, remote, and custom branch prefix with live preview", async () => {
    render(<RepositoryGitPage project={project} />);

    const baseSelect = (await screen.findByLabelText("Base branch for new workspaces")) as HTMLSelectElement;
    await waitFor(() => expect(screen.getByRole("option", { name: "origin/develop" })).toBeTruthy());
    fireEvent.change(baseSelect, { target: { value: "origin/develop" } });
    await waitFor(() =>
      expect(mocks.updateProject).toHaveBeenCalledWith("/repos/terminalx", {
        repositorySettings: {
          filesToCopy: [".env"],
          defaultBaseBranch: "origin/develop",
        },
      }),
    );

    const remoteSelect = screen.getByLabelText("Remote") as HTMLSelectElement;
    fireEvent.change(remoteSelect, { target: { value: "upstream" } });
    await waitFor(() =>
      expect(mocks.updateProject).toHaveBeenCalledWith("/repos/terminalx", {
        repositorySettings: {
          filesToCopy: [".env"],
          remote: "upstream",
        },
      }),
    );

    expect(screen.getByTestId("next-branch-preview").textContent).toBe("Next branch: raccoon/fix-flaky-relay-test");

    mocks.resolve.mockResolvedValueOnce({
      registry: [],
      warnings: [],
      trust: null,
      values: {
        branchPrefix: {
          value: "tx/",
          source: "repositoryLocal",
          locked: false,
          redacted: false,
          layers: [
            { layer: "defaults", value: "raccoon/", redacted: false },
            { layer: "repositoryLocal", value: "tx/", redacted: false },
          ],
        },
        removeWorkspaceBehavior: {
          value: "ask",
          source: "defaults",
          locked: false,
          redacted: false,
          layers: [{ layer: "defaults", value: "ask", redacted: false }],
        },
      },
    });
    fireEvent.click(screen.getByLabelText("Custom"));
    const customInput = screen.getByLabelText("Custom branch prefix");
    fireEvent.change(customInput, { target: { value: "tx/" } });
    // Live preview updates immediately while typing, before blur or Enter saves.
    expect(screen.getByTestId("next-branch-preview").textContent).toBe("Next branch: tx/fix-flaky-relay-test");
    fireEvent.blur(customInput);
    await waitFor(() => expect(mocks.write).toHaveBeenCalledWith("/repos/terminalx", "repositoryLocal", "branchPrefix", "tx/"));
    await waitFor(() => expect(screen.getByTestId("next-branch-preview").textContent).toBe("Next branch: tx/fix-flaky-relay-test"));
  });

  it("shows Managed lock state on When removing a workspace", async () => {
    mocks.resolve.mockResolvedValue({
      registry: [],
      warnings: [],
      trust: null,
      values: {
        branchPrefix: {
          value: "raccoon/",
          source: "defaults",
          locked: false,
          redacted: false,
          layers: [{ layer: "defaults", value: "raccoon/", redacted: false }],
        },
        removeWorkspaceBehavior: {
          value: "keep",
          source: "managed",
          locked: true,
          redacted: false,
          layers: [
            { layer: "defaults", value: "ask", redacted: false },
            { layer: "managed", value: "keep", redacted: false },
          ],
        },
      },
    });
    render(<RepositoryGitPage project={project} />);
    const removeSelect = (await screen.findByLabelText("When removing a workspace")) as HTMLSelectElement;
    await waitFor(() => expect(removeSelect.value).toBe("keep"));
    expect(removeSelect.disabled).toBe(true);
    expect(screen.getByText(/Locked by managed configuration/)).toBeTruthy();
  });
});
