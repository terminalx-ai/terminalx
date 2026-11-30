import { beforeEach, describe, expect, it } from "vitest";
import { dismissError, getErrorToasts } from "@/lib/errorToasts";
import { forkNotice, showForkError, showForkSuccess } from "./forkNotices";

beforeEach(() => {
  for (const toast of [...getErrorToasts()]) dismissError(toast.id);
});

describe("fork notices and toasts (PRO-236)", () => {
  it("formats transcript notices for per-turn and latest forks", () => {
    expect(forkNotice({ forkedFromTitle: "Fix duplicate permission cards", forkedFromTurn: 2 })).toBe(
      'Forked from "Fix duplicate permission cards", turn 2',
    );
    expect(forkNotice({ forkedFromTitle: "Fix duplicate permission cards", forkedFromTurn: null })).toBe(
      'Forked from "Fix duplicate permission cards"',
    );
    expect(forkNotice({})).toBeNull();
  });

  it("shows success toasts with turn counts and detached-HEAD warnings", () => {
    showForkSuccess("tab", 2);
    expect(getErrorToasts().at(-1)).toMatchObject({
      title: "Forked to a new tab from turn 2",
      tone: "success",
      copy: false,
    });

    showForkSuccess("session", 3, "Files were not restored.");
    expect(getErrorToasts().at(-1)).toMatchObject({
      title: "Forked to a new session from turn 3",
      action: "Files were not restored",
      tone: "warning",
      copy: false,
    });

    showForkError(new Error("Can't fork: HEAD is detached. Check out a branch in this worktree, then try again."));
    expect(getErrorToasts().at(-1)).toMatchObject({
      title: "Can't fork: HEAD is detached",
      action: "Check out a branch in this worktree, then try again",
      tone: "warning",
      icon: "branch",
      copy: false,
    });
  });
});
