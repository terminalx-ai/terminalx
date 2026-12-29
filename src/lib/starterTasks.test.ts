import { expect, it } from "vitest";
import type { WorkStatus } from "@/types/session";
import { starterTasks } from "./starterTasks";

const status = (more: Partial<WorkStatus> = {}): WorkStatus => ({ isRepo: true, dirty: false, branch: "main", upstream: null, ahead: 0, behind: 0, defaultBranch: "main", aheadOfBase: 0, head: "a", ...more });
const ids = (input: Parameters<typeof starterTasks>[0]) => starterTasks(input).map((task) => task.id);
const git = { kind: "git" as const };

it("offers something new to build where there is no project or an empty one", () => {
  expect(ids({ project: null })).toEqual(["web-app", "plan-idea", "script"]);
  expect(ids({ project: git, status: status(), entries: [".git", "README.md", "LICENSE"] })).toEqual(["web-app", "plan-idea", "script"]);
});

it("puts the state of the checkout first", () => {
  expect(ids({ project: git, status: status({ dirty: true }), entries: ["src", "README.md"] })[0]).toBe("review-changes");
  expect(ids({ project: git, status: status({ dirty: true, conflicted: ["a.ts"] }), entries: ["src", "README.md"] })[0]).toBe("conflicts");
  expect(ids({ project: git, status: status({ branch: "feature", aheadOfBase: 2 }), entries: ["src", "README.md"] })[0]).toBe("review-branch");
});

it("does not offer to review changes that are not there", () => {
  expect(ids({ project: git, status: status(), entries: ["src", "README.md"] })).toEqual(["explore-codebase", "find-bug", "plan-idea"]);
});

it("names what the folder lacks, and concludes nothing while it is unknown", () => {
  expect(ids({ project: git, status: status(), entries: ["main.py"] })).toEqual(["explore-codebase", "first-tests", "readme"]);
  expect(ids({ project: git, status: status(), entries: null })).toEqual(["explore-codebase", "find-bug", "plan-idea"]);
});

it("explains the codebase later to someone who has worked in it", () => {
  expect(ids({ project: git, status: status(), entries: ["src", "README.md"], worked: true })[0]).toBe("find-bug");
});
