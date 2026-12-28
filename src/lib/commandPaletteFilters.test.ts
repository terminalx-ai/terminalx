import { beforeEach, describe, expect, it } from "vitest";
import {
  buildSessionFilterChips,
  loadPaletteFilters,
  paletteFilterOwner,
  removePaletteFilter,
  savePaletteFilter,
  sessionMatchesFilterChip,
  sessionStatusBucket,
  setActivePaletteFilter,
} from "./commandPaletteFilters";
import type { Project } from "@/types/session";

const projects: Project[] = [
  { path: "/code/terminalx", name: "terminalx" },
  { path: "/code/docs", name: "docs" },
  { path: "/code/old", name: "old", archived: true },
];

beforeEach(() => {
  localStorage.clear();
});

describe("command palette session filter chips (PRO-197)", () => {
  it("maps account status to owner key (email when signed in, local otherwise)", () => {
    expect(paletteFilterOwner(null)).toBe("local");
    expect(paletteFilterOwner({ state: "signed-out", identity: null, expiresAt: null, lastError: null })).toBe("local");
    expect(
      paletteFilterOwner({
        state: "signed-in",
        identity: { name: "Alice", email: "alice@procyon.ai", organization: "Procyon" },
        expiresAt: null,
        lastError: null,
      }),
    ).toBe("alice@procyon.ai");
  });

  it("remembers active and custom saved filter chips per account without cross-account leakage", () => {
    setActivePaletteFilter("alice@procyon.ai", "needs");
    const { created } = savePaletteFilter("alice@procyon.ai", {
      label: "Auth PRs",
      query: "auth",
      baseChipId: "project:/code/terminalx",
    });

    expect(loadPaletteFilters("alice@procyon.ai")).toEqual({
      activeChipId: created.id,
      saved: [created],
    });
    expect(loadPaletteFilters("bob@procyon.ai")).toEqual({
      activeChipId: "all",
      saved: [],
    });

    const afterRemove = removePaletteFilter("alice@procyon.ai", created.id);
    expect(afterRemove).toEqual({ activeChipId: "all", saved: [] });
  });

  it("builds built-in chips in screen 07.03 order and omits archived projects", () => {
    const chips = buildSessionFilterChips(projects, [], 2);
    expect(chips.map((chip) => chip.label)).toEqual(["All", "Needs you", "Mine", "terminalx", "docs", "Working"]);
    expect(chips[1]).toMatchObject({ id: "needs", count: 2 });
  });

  it("buckets statuses into Needs you, Working, In review, Idle and Archived", () => {
    expect(sessionStatusBucket({ id: "needs_permission" })).toBe("needs");
    expect(sessionStatusBucket({ id: "checks_failing" })).toBe("needs");
    expect(sessionStatusBucket({ id: "working" })).toBe("working");
    expect(sessionStatusBucket({ id: "open_pr" })).toBe("review");
    expect(sessionStatusBucket({ id: "ready_to_merge" })).toBe("review");
    expect(sessionStatusBucket({ id: "uncommitted" })).toBe("idle");
    expect(sessionStatusBucket({ id: "no_changes" })).toBe("idle");
    expect(sessionStatusBucket({ id: "needs_permission" }, true)).toBe("archived");
    // Overview's rule decides who needs the reader; a pull request in trouble is still one in review.
    expect(sessionStatusBucket({ id: "working" }, false, true)).toBe("needs");
    expect(sessionStatusBucket({ id: "checks_failing" }, false, false)).toBe("review");
    expect(sessionStatusBucket({ id: "needs_attention" }, false, false)).toBe("idle");
  });

  it("evaluates built-in and saved filter chips accurately", () => {
    const needsTarget = { projectPath: "/code/terminalx", isLocal: true, isMine: true, status: { id: "needs_permission" }, searchText: "Fix auth login" };
    const workingTarget = { projectPath: "/code/docs", isLocal: true, isMine: false, status: { id: "working" }, searchText: "Update docs" };
    const archivedTarget = { projectPath: "/code/terminalx", archived: true, isLocal: true, isMine: true, status: { id: "needs_permission" }, searchText: "Old auth" };

    expect(sessionMatchesFilterChip(needsTarget, "needs", [])).toBe(true);
    expect(sessionMatchesFilterChip(archivedTarget, "needs", [])).toBe(false);
    expect(sessionMatchesFilterChip(workingTarget, "working", [])).toBe(true);
    expect(sessionMatchesFilterChip(workingTarget, "mine", [])).toBe(false);
    expect(sessionMatchesFilterChip(needsTarget, "mine", [])).toBe(true);
    expect(sessionMatchesFilterChip(needsTarget, "project:/code/terminalx", [])).toBe(true);
    expect(sessionMatchesFilterChip(workingTarget, "project:/code/terminalx", [])).toBe(false);

    const saved = [{ id: "saved:1", label: "Auth", query: "auth", baseChipId: "project:/code/terminalx" }];
    expect(sessionMatchesFilterChip(needsTarget, "saved:1", saved)).toBe(true);
    expect(sessionMatchesFilterChip(workingTarget, "saved:1", saved)).toBe(false);
  });
});
