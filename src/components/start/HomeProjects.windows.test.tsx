// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

const PATH = "C:\\Users\\Mia Berger\\code\\shop-web";
vi.mock("@/lib/projectStart", () => ({
  projectStart: { found: async () => [{ path: PATH, name: "shop-web", agents: ["claude"] }] },
  recentProjects: () => [],
  openRecentProject: vi.fn(),
}));
vi.mock("@/lib/sessions", () => ({ useSessionStore: () => ({ projects: [], sessions: [] }) }));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "C:\\Users\\Mia Berger\\" }));

import { HomeProjects } from "./HomeProjects";

afterEach(cleanup);

it("shows a project under a Windows home short, with the whole path in the tooltip", async () => {
  render(<HomeProjects onError={() => {}} />);
  await screen.findByText("~/code/shop-web");
  expect(screen.getByRole("button", { name: "Add shop-web" }).title).toBe(PATH);
});
