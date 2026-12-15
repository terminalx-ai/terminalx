import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SkillInstallPreview } from "@/types/skills";
import { InstallSkillDialog } from "./InstallSkillDialog";

const api = vi.hoisted(() => ({
  installPreview: vi.fn(),
  installCancel: vi.fn(async () => {}),
  installDiscard: vi.fn(async () => {}),
  install: vi.fn(),
}));
vi.mock("@/lib/api", async (original) => ({ ...(await original<typeof import("@/lib/api")>()), skills: api }));

const preview: SkillInstallPreview = {
  token: "token-1",
  url: "https://example.com/team/skills.git",
  skills: [
    {
      folder: "skills/pdf",
      name: "pdf-tools",
      description: "Read and fill PDF forms.",
      files: [
        { path: "SKILL.md", bytes: 512, executable: false },
        { path: "scripts/fill.sh", bytes: 2048, executable: true },
      ],
      totalBytes: 2560,
      hasExecutables: true,
      targets: [
        { agent: "claude", path: "~/.claude/skills/pdf-tools/", exists: true, backup: "~/.terminalx/backups/skills/claude/pdf-tools.bak-2026-12-01" },
        { agent: "codex", path: "~/.codex/skills/pdf-tools/", exists: false, backup: null },
      ],
      problem: null,
    },
  ],
};

beforeEach(() => {
  Object.values(api).forEach((fn) => fn.mockReset());
  api.installCancel.mockResolvedValue(undefined);
  api.installDiscard.mockResolvedValue(undefined);
});
afterEach(cleanup);

async function previewed(onInstalled = vi.fn()) {
  api.installPreview.mockResolvedValue(preview);
  render(<InstallSkillDialog onClose={() => {}} onInstalled={onInstalled} />);
  expect(screen.getByText(/private folder on this computer/)).toBeTruthy();
  fireEvent.change(screen.getByLabelText("Repository URL (https://)"), { target: { value: " https://example.com/team/skills.git " } });
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  await screen.findByTestId("install-skill-preview");
  return onInstalled;
}

it("shows the previewed skill with its files, sizes, executable warning and the backup of a skill of that name", async () => {
  await previewed();
  expect(api.installPreview).toHaveBeenCalledWith(expect.any(String), "https://example.com/team/skills.git", null);
  expect(screen.getByText("pdf-tools")).toBeTruthy();
  expect(screen.getByText("Read and fill PDF forms.")).toBeTruthy();
  expect(screen.getByText("scripts/fill.sh")).toBeTruthy();
  expect(screen.getByText("2.0 KB")).toBeTruthy();
  expect(screen.getByTestId("install-skill-executables").textContent).toContain("executable files");
  expect(screen.getByText(/Claude Code already has a skill named pdf-tools/).textContent).toContain("pdf-tools.bak-2026-12-01");
  expect(screen.queryByText(/Codex already has/)).toBeNull();
});

it("installs the chosen skill for the ticked agents and refreshes the list", async () => {
  api.install.mockResolvedValue([{ path: "~/.claude/skills/pdf-tools", backup: "~/.terminalx/backups/skills/claude/pdf-tools.bak-2026-12-01" }, { path: "~/.codex/skills/pdf-tools", backup: null }]);
  const onInstalled = await previewed();
  fireEvent.click(screen.getByLabelText("Install for Codex"));
  fireEvent.click(screen.getByRole("button", { name: "Install" }));
  await waitFor(() => expect(api.install).toHaveBeenCalledWith("token-1", "skills/pdf", ["claude", "codex"]));
  await waitFor(() => expect(onInstalled).toHaveBeenCalled());
  expect((await screen.findByText(/Installed to/)).textContent).toContain("~/.codex/skills/pdf-tools");
});

it("shows the backend's error as given", async () => {
  api.installPreview.mockRejectedValue("Only https:// repository URLs can be installed from.");
  render(<InstallSkillDialog onClose={() => {}} onInstalled={() => {}} />);
  fireEvent.change(screen.getByLabelText("Repository URL (https://)"), { target: { value: "git@example.com:team/skills.git" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  expect((await screen.findByRole("alert")).textContent).toBe("Only https:// repository URLs can be installed from.");

  api.installPreview.mockResolvedValue(preview);
  api.install.mockRejectedValue("Nothing was installed: the downloaded files changed since the preview. Preview the repository again.");
  fireEvent.change(screen.getByLabelText("Repository URL (https://)"), { target: { value: "https://example.com/team/skills.git" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  await screen.findByTestId("install-skill-preview");
  fireEvent.click(screen.getByRole("button", { name: "Install" }));
  expect((await screen.findByRole("alert")).textContent).toContain("changed since the preview");
});

it("puts an unused preview away when the dialog closes", async () => {
  api.installPreview.mockResolvedValue(preview);
  const view = render(<InstallSkillDialog onClose={() => {}} onInstalled={() => {}} />);
  fireEvent.change(screen.getByLabelText("Repository URL (https://)"), { target: { value: "https://example.com/team/skills.git" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  await screen.findByTestId("install-skill-preview");
  view.unmount();
  expect(api.installDiscard).toHaveBeenCalledWith("token-1");
});

it("says when the download could not be cancelled", async () => {
  api.installPreview.mockReturnValue(new Promise(() => {}));
  api.installCancel.mockRejectedValue(new Error("the download already finished"));
  render(<InstallSkillDialog onClose={() => {}} onInstalled={() => {}} />);
  fireEvent.change(screen.getByLabelText("Repository URL (https://)"), { target: { value: "https://example.com/team/skills.git" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  fireEvent.click(await screen.findByRole("button", { name: "Cancel download" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("Couldn't cancel the download");
  expect(alert.textContent).toContain("the download already finished");
});

it("reports a preview that could not be put away instead of dropping the failure", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  api.installPreview.mockResolvedValue(preview);
  api.installDiscard.mockRejectedValue(new Error("the folder is in use"));
  const view = render(<InstallSkillDialog onClose={() => {}} onInstalled={() => {}} />);
  fireEvent.change(screen.getByLabelText("Repository URL (https://)"), { target: { value: "https://example.com/team/skills.git" } });
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  await screen.findByTestId("install-skill-preview");
  view.unmount();
  await waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("the folder is in use")));
  warn.mockRestore();
});
