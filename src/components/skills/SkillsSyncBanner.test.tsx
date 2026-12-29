import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SkillsSyncBanner } from "./SkillsSyncBanner";
import type { SkillsLockStatus, SkillsSyncResult } from "@/types/skills";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  sync: vi.fn(),
}));

vi.mock("@/lib/skillsSync", () => ({
  skillsSync: {
    status: mocks.status,
    sync: mocks.sync,
  },
}));

const sampleStatus: SkillsLockStatus = {
  projectPath: "/repos/web",
  lockfileExists: true,
  lockfilePath: "/repos/web/skills-lock.json",
  lockfileVersion: "1",
  skills: [
    {
      name: "alpha-skill",
      source: "acme/skills",
      status: "synced",
      installedScope: "repo",
      installedPath: "/repos/web/.agents/skills/alpha-skill",
    },
    {
      name: "beta-skill",
      source: "acme/skills",
      status: "drifted",
      installedScope: "personal",
      reason: "Installed skill contents differ from computedHash in skills-lock.json",
    },
    {
      name: "gamma-skill",
      source: "acme/skills",
      status: "missing",
      reason: "Not installed in .agents/skills, .claude/skills, ~/.agents/skills, or ~/.claude/skills",
    },
  ],
  total: 3,
  syncedCount: 1,
  missingCount: 1,
  driftedCount: 1,
  autoSyncEnabled: false,
  trustRequired: false,
  recommendedSubcommand: "experimental_install",
};

beforeEach(() => {
  mocks.status.mockReset();
  mocks.sync.mockReset();
});

afterEach(cleanup);

describe("SkillsSyncBanner", () => {
  it("renders nothing when no project or lockfile is absent", async () => {
    const { rerender, container } = render(<SkillsSyncBanner projectPath={null} />);
    expect(container.firstChild).toBeNull();
    expect(mocks.status).not.toHaveBeenCalled();

    mocks.status.mockResolvedValue({
      ...sampleStatus,
      lockfileExists: false,
      skills: [],
      total: 0,
      syncedCount: 0,
      missingCount: 0,
      driftedCount: 0,
    });
    rerender(<SkillsSyncBanner projectPath="/repos/web" />);
    await waitFor(() => expect(mocks.status).toHaveBeenCalledWith("/repos/web"));
    expect(screen.queryByTestId("skills-sync-banner")).toBeNull();
  });

  it("surfaces synced, missing, and drifted skills and only syncs on explicit click", async () => {
    mocks.status.mockResolvedValue(sampleStatus);
    const syncedStatus: SkillsLockStatus = {
      ...sampleStatus,
      syncedCount: 3,
      missingCount: 0,
      driftedCount: 0,
      skills: sampleStatus.skills.map((s) => ({ ...s, status: "synced", reason: undefined })),
    };
    const syncResult: SkillsSyncResult = {
      ok: true,
      subcommand: "experimental_install",
      command: "npx --yes skills experimental_install",
      exitCode: 0,
      stdout: "Installed 2 skills",
      stderr: "",
      status: syncedStatus,
    };
    mocks.sync.mockResolvedValue(syncResult);
    const onSynced = vi.fn();

    render(<SkillsSyncBanner projectPath="/repos/web" onSynced={onSynced} />);

    await screen.findByTestId("skills-sync-banner");
    expect(screen.getByText("2 of this project’s skills are missing or changed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Skills this project asks for: 1 in place, 1 missing, 1 changed" })).toBeTruthy();
    expect(screen.getByText("alpha-skill")).toBeTruthy();
    expect(screen.getByText("beta-skill")).toBeTruthy();
    expect(screen.getByText("gamma-skill")).toBeTruthy();

    // Must never auto-run sync on mount.
    expect(mocks.sync).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Sync skills/i }));

    await waitFor(() =>
      expect(mocks.sync).toHaveBeenCalledWith("/repos/web", "experimental_install"),
    );
    await screen.findByText("This project’s skills are all in place");
    expect(screen.getByText("Ran npx --yes skills experimental_install")).toBeTruthy();
    expect(onSynced).toHaveBeenCalledTimes(1);
  });

  it("displays parse errors and sync command failures", async () => {
    mocks.status.mockResolvedValue({
      ...sampleStatus,
      parseError: "skills-lock.json is not valid JSON",
      skills: [],
      total: 0,
      syncedCount: 0,
      missingCount: 0,
      driftedCount: 0,
    });

    const { rerender } = render(<SkillsSyncBanner projectPath="/repos/broken" />);
    expect(await screen.findByText("skills-lock.json is not valid JSON")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Sync skills/i })).toBeNull();

    mocks.status.mockResolvedValue(sampleStatus);
    mocks.sync.mockResolvedValue({
      ok: false,
      subcommand: "experimental_install",
      command: "npx --yes skills experimental_install",
      exitCode: 1,
      stdout: "",
      stderr: "registry unreachable",
      status: sampleStatus,
    });

    rerender(<SkillsSyncBanner projectPath="/repos/web" />);
    fireEvent.click(await screen.findByRole("button", { name: /Sync skills/i }));
    expect((await screen.findByRole("alert")).textContent).toContain("registry unreachable");
  });
});
