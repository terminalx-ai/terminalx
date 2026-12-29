import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectMemoryEntry, ProjectMemoryView, UpsertProjectMemoryInput } from "@/lib/api";

const mocks = vi.hoisted(() => ({
  list: vi.fn<(projectPath: string, topic?: string | null, query?: string | null) => Promise<ProjectMemoryView>>(),
  upsert: vi.fn<(projectPath: string, entry: UpsertProjectMemoryInput) => Promise<ProjectMemoryEntry>>(),
  del: vi.fn<(projectPath: string, id: string) => Promise<boolean>>(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async () => () => {}),
}));

vi.mock("@/lib/api", async () => {
  const actual = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
  return {
    ...actual,
    projectMemory: {
      list: mocks.list,
      upsert: mocks.upsert,
      delete: mocks.del,
    },
  };
});

import { TooltipProvider } from "@/components/ui/tooltip";
import { ProjectSharedMemory } from "./ProjectSharedMemory";

function sampleView(entries: ProjectMemoryEntry[]): ProjectMemoryView {
  const counts = new Map<string, number>();
  for (const e of entries) counts.set(e.topic, (counts.get(e.topic) ?? 0) + 1);
  return {
    projectPath: "/repos/web",
    markdownPath: "/home/.raccoon/project-memory/abc/MEMORY.md",
    totalCount: entries.length,
    topics: Array.from(counts, ([topic, count]) => ({ topic, count })),
    entries,
  };
}

describe("ProjectSharedMemory", () => {
  beforeEach(() => {
    mocks.list.mockReset();
    mocks.upsert.mockReset();
    mocks.del.mockReset();
  });

  afterEach(cleanup);

  it("says what notes are for when there are none, without naming tools", async () => {
    mocks.list.mockResolvedValue(sampleView([]));
    render(<TooltipProvider><ProjectSharedMemory path="/repos/web" /></TooltipProvider>);
    expect(await screen.findByText("No notes yet")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add a note" })).toBeTruthy();
    expect(document.body.textContent).not.toContain("memory_");
  });

  it("renders entries from multiple agents, pins, and creates a new memory", async () => {
    const claudeNote: ProjectMemoryEntry = {
      id: "m1",
      topic: "architecture",
      title: "JWT auth middleware",
      content: "Validate JWT signature before checking org roles.",
      tags: ["security", "auth"],
      authorAgent: "claude",
      authorModel: "claude-opus-4-6",
      pinned: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const codexNote: ProjectMemoryEntry = {
      id: "m2",
      topic: "conventions",
      title: "Test command",
      content: "Run `pnpm vitest run` for frontend tests.",
      tags: ["testing"],
      authorAgent: "codex",
      authorModel: "gpt-5.4",
      pinned: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    mocks.list.mockResolvedValue(sampleView([claudeNote, codexNote]));
    mocks.upsert.mockResolvedValue({ ...codexNote, pinned: true });
    mocks.del.mockResolvedValue(true);

    render(<TooltipProvider><ProjectSharedMemory path="/repos/web" /></TooltipProvider>);
    expect(await screen.findByText("JWT auth middleware")).toBeTruthy();
    expect(screen.getByText("Test command")).toBeTruthy();
    expect(screen.getByText("Claude")).toBeTruthy();
    expect(screen.getByText("Codex")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Pin Test command" }));
    await waitFor(() =>
      expect(mocks.upsert).toHaveBeenCalledWith(
        "/repos/web",
        expect.objectContaining({ id: "m2", pinned: true }),
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Delete Test command" }));
    await waitFor(() => expect(mocks.del).toHaveBeenCalledWith("/repos/web", "m2"));
    // Deleting is taken back rather than asked about.
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => expect(mocks.upsert).toHaveBeenLastCalledWith("/repos/web", expect.objectContaining({ id: null, title: "Test command", tags: ["testing"], pinned: false })));
  });
});
