import { describe, it, expect, vi, beforeEach } from "vitest";
import type { CloudWorkspace } from "@/lib/api";
import {
  cloudSessionWebUrl,
  copyWorkspaceLink,
  isValidOrganizationSlug,
  suggestOrganizationSlug,
  workspaceLabel,
  workspaceOwner,
  workspaceWebUrl,
} from "./cloudWorkspaceLinks";
import { buildCloudPaletteProjects } from "./commandPalette";

const copy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/clipboard", () => ({ copyText: copy }));

const workspace: CloudWorkspace = {
  id: "ws",
  orgId: "org",
  name: "feature/team",
  number: 12,
  ownerName: "Team Owner",
  webUrl: "https://console.terminalx.ai/o/team/w/12",
  provider: "hetzner",
  state: "suspended",
  accessMode: "organization",
  createdAt: 1,
  updatedAt: 1,
  releaseDisposition: null,
};

beforeEach(() => {
  copy.mockReset().mockResolvedValue(undefined);
});

describe("cloud workspace links (PRO-163)", () => {
  it("copies the server canonical link or builds from org slug and number without waking compute", async () => {
    await copyWorkspaceLink(workspace);
    expect(copy).toHaveBeenCalledWith("https://console.terminalx.ai/o/team/w/12");

    await copyWorkspaceLink({ ...workspace, webUrl: undefined }, "acme-team");
    expect(copy).toHaveBeenLastCalledWith("https://console.terminalx.ai/o/acme-team/w/12");

    expect(workspaceWebUrl({ ...workspace, webUrl: undefined }, "acme-team")).toBe(
      "https://console.terminalx.ai/o/acme-team/w/12",
    );
    await expect(copyWorkspaceLink({ ...workspace, webUrl: undefined })).rejects.toThrow("Refresh");
    expect(copy).toHaveBeenCalledTimes(2);
  });

  it("formats workspace number and owner while staying compatible with older servers", () => {
    expect(workspaceLabel(workspace)).toBe("#12 · feature/team");
    expect(workspaceOwner(workspace)).toBe("Team Owner");
    expect(workspaceLabel({ name: "Old server" })).toBe("Old server");
    expect(workspaceOwner({ createdBy: "user-1" })).toBe("user-1");
  });

  it("validates and suggests 3 to 40 character Organization IDs", () => {
    expect(isValidOrganizationSlug("acme-team")).toBe(true);
    expect(isValidOrganizationSlug("abc")).toBe(true);
    expect(isValidOrganizationSlug("ab")).toBe(false);
    expect(isValidOrganizationSlug("a".repeat(41))).toBe(false);
    expect(isValidOrganizationSlug("Acme")).toBe(false);
    expect(isValidOrganizationSlug("-acme")).toBe(false);
    expect(suggestOrganizationSlug("Acme Team")).toBe("acme-team");
    expect(suggestOrganizationSlug("AI")).toBe("ai-org");
  });

  it("indexes numbered workspaces by number and owner in the command palette", () => {
    const entries = buildCloudPaletteProjects([
      {
        key: "project",
        identity: "github.com/a/b",
        fullName: "a/b",
        orgName: "Team",
        blank: false,
        workspaces: [
          {
            key: "cloud:org:ws",
            name: workspace.name,
            number: 12,
            ownerName: "Team Owner",
            lastActivity: 1,
          },
        ],
      },
    ]);
    const entry = entries.find((item) => item.cloudWorkspaceKey);
    expect(entry?.primary).toBe("#12 · feature/team");
    expect(entry?.secondary).toContain("Team Owner");
    expect(entry?.cloudWorkspaceKey).toBe("cloud:org:ws");
  });

  it("appends session, tab, and turn query params to cloud workspace links", () => {
    expect(cloudSessionWebUrl(workspace, null, { session: "s-1" })).toBe(
      "https://console.terminalx.ai/o/team/w/12?session=s-1",
    );
    expect(cloudSessionWebUrl(workspace, null, { session: "s-1", tab: "t-2" })).toBe(
      "https://console.terminalx.ai/o/team/w/12?session=s-1&tab=t-2",
    );
    expect(cloudSessionWebUrl(workspace, null, { session: "s-1", tab: "t-2", turn: "turn-9" })).toBe(
      "https://console.terminalx.ai/o/team/w/12?session=s-1&tab=t-2&turn=turn-9",
    );
    expect(cloudSessionWebUrl({ ...workspace, webUrl: undefined }, "acme-team", { session: "s-1", tab: "t-2" })).toBe(
      "https://console.terminalx.ai/o/acme-team/w/12?session=s-1&tab=t-2",
    );
    expect(cloudSessionWebUrl({ ...workspace, webUrl: undefined }, null, { session: "s-1" })).toBeNull();
  });
});
