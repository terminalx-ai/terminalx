// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ found: vi.fn() }));
vi.mock("@/lib/projectStart", () => ({
  projectStart: { found: mocks.found },
  recentProjects: () => [],
  openRecentProject: vi.fn(),
}));
vi.mock("@/lib/sessions", () => ({ useSessionStore: () => ({ projects: [], sessions: [] }) }));
vi.mock("@/lib/homePath", () => ({ useHome: () => "/Users/sample", homeShort: (path: string) => path }));

import { HomeProjects } from "./HomeProjects";

afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("says, in one short line, that looking for projects failed instead of showing nothing", async () => {
  mocks.found.mockRejectedValue("could not read the agents' folders");
  render(<HomeProjects onError={() => {}} />);
  const note = await screen.findByTestId("found-projects-error");
  expect(note.textContent).toContain("Could not look for projects");
  expect(note.textContent).toContain("could not read the agents' folders");
});

it("shows nothing when there is nothing found and nothing failed", async () => {
  mocks.found.mockResolvedValue([]);
  const { container } = render(<HomeProjects onError={() => {}} />);
  await Promise.resolve();
  expect(container.textContent).toBe("");
});
