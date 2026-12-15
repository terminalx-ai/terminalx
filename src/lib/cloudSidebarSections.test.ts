import { afterEach, describe, expect, it, vi } from "vitest";
import { createCloudSection, deleteCloudSection, discardCloudSectionDrafts, freeSectionName, groupIntoSections, isCloudSectionDraft } from "./cloudSidebarSections";
import * as account from "@/lib/account";
import * as prefs from "@/lib/prefs";
import type { CloudProject } from "@/types/target";

// PRO-23: the reader's own sections of an organization's cloud projects.

const project = (identity: string): CloudProject => ({ key: `cloud:org-a:${identity}`, orgId: "org-a", identity, fullName: identity, selected: true, pinned: false, blank: false, workspaces: [] });

afterEach(() => {
  discardCloudSectionDrafts();
  vi.restoreAllMocks();
});

describe("grouping projects into sections", () => {
  const projects = [project("acme/api"), project("acme/docs"), project("acme/web")];

  it("keeps the sidebar's own order inside each section and lists the rest as ungrouped", () => {
    const grouped = groupIntoSections(projects, [
      { id: "b", name: "Parked", projects: ["acme/web", "acme/api"] },
      { id: "a", name: "Empty", projects: [] },
    ]);
    expect(grouped.sections.map(({ section, projects: inSection }) => [section.name, inSection.map((p) => p.identity)])).toEqual([
      ["Parked", ["acme/api", "acme/web"]],
      ["Empty", []],
    ]);
    expect(grouped.ungrouped.map((p) => p.identity)).toEqual(["acme/docs"]);
  });

  it("puts a project named by two sections (a hand-edited file) in the first only, and skips projects not shown", () => {
    const grouped = groupIntoSections(projects, [
      { id: "a", name: "One", projects: ["acme/api", "acme/gone"] },
      { id: "b", name: "Two", projects: ["acme/api"] },
    ]);
    expect(grouped.sections.map(({ projects: inSection }) => inSection.map((p) => p.identity))).toEqual([["acme/api"], []]);
  });
});

describe("a new section's name", () => {
  it("is the first free one", () => {
    expect(freeSectionName([])).toBe("New section");
    expect(freeSectionName([{ id: "a", name: "new section", projects: [] }, { id: "b", name: "New section 2", projects: [] }])).toBe("New section 3");
  });
});

describe("deleting an unpersisted draft section", () => {
  it("removes the draft without a redundant setPrefs write", () => {
    vi.spyOn(account, "getAccount").mockReturnValue({
      status: { state: "signed-in", identity: { email: "a@example.com" }, context: { account: "acct-1", scope: "s", revision: "1" } },
      ready: true,
      busy: false,
    } as ReturnType<typeof account.getAccount>);
    const setPrefsSpy = vi.spyOn(prefs, "setPrefs");
    const id = createCloudSection("org-a");
    expect(isCloudSectionDraft("org-a", id)).toBe(true);
    setPrefsSpy.mockClear();
    deleteCloudSection("org-a", id);
    expect(isCloudSectionDraft("org-a", id)).toBe(false);
    expect(setPrefsSpy).not.toHaveBeenCalled();
  });
});
