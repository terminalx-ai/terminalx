import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke, convertFileSrc: (path: string) => path, Channel: class {}, Resource: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

import { CodexProjectNotice } from "./CodexProjectNotice";

let left: { files: string[]; approvable: boolean } | null;
let answer: () => Promise<boolean>;
const calls = (command: string) => invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args);
beforeEach(() => {
  left = { files: [".codex/config.toml", ".codex/hooks.json"], approvable: true };
  answer = async () => { left = null; return true; };
  invoke.mockReset().mockImplementation((command: string) => command === "codex_project_left_out" ? Promise.resolve(left) : command === "codex_project_review" ? answer() : Promise.resolve(null));
});
afterEach(cleanup);

const notice = () => screen.queryByTestId("codex-project-left-out");

it("says what a chat leaves out, and goes once a person has approved it", async () => {
  render(<CodexProjectNotice sessionId="s" tabId="t" moved="idle" />);
  expect((await screen.findByRole("status")).textContent).toContain("Codex settings and AGENTS.md are not used until you approve them");
  expect(screen.getByTestId("codex-project-left-out").title).toBe(".codex/config.toml\n.codex/hooks.json");
  fireEvent.click(screen.getByRole("button", { name: "Review" }));
  await waitFor(() => expect(notice()).toBeNull());
  expect(calls("codex_project_review")).toEqual([{ sessionId: "s", tabId: "t" }]);
});

it("stays after a no, and says why it could not be approved", async () => {
  answer = async () => false;
  render(<CodexProjectNotice sessionId="s" tabId="t" moved="idle" />);
  fireEvent.click(await screen.findByRole("button", { name: "Review" }));
  await waitFor(() => expect(calls("codex_project_left_out")).toHaveLength(2));
  expect(screen.queryByRole("alert")).toBeNull();
  answer = () => Promise.reject("The project's Codex settings changed while you were looking. Look at them again.");
  fireEvent.click(await screen.findByRole("button", { name: "Review" }));
  expect((await screen.findByRole("alert")).textContent).toContain("changed while you were looking");
  expect(notice()).not.toBeNull();
});

it("shows nothing where nothing is left out, and looks again when the chat moves", async () => {
  const later = left;
  left = null;
  const view = render(<CodexProjectNotice sessionId="s" tabId="t" moved="idle" />);
  await waitFor(() => expect(calls("codex_project_left_out")).toHaveLength(1));
  expect(notice()).toBeNull();
  left = later;
  view.rerender(<CodexProjectNotice sessionId="s" tabId="t" moved="in_progress" />);
  await waitFor(() => expect(notice()).not.toBeNull());
});

it("offers no approval for what cannot be read whole", async () => {
  left = { files: [".codex/elsewhere"], approvable: false };
  render(<CodexProjectNotice sessionId="s" tabId="t" moved="idle" />);
  expect((await screen.findByRole("status")).textContent).toContain("cannot be read whole");
  expect(screen.queryByRole("button")).toBeNull();
});
