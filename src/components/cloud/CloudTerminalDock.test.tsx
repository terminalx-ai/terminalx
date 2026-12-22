// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ store: { terminals: [], selected: null, listed: false } as { terminals: unknown[]; selected: string | null; listed: boolean } }));
vi.mock("@/lib/cloudTerminals", () => ({ useCloudTerminals: () => mocks.store, closeCloudTerminal: vi.fn(), selectCloudTerminal: vi.fn() }));
vi.mock("@/components/cloud/CloudTerminalPane", () => ({ CloudTerminalPane: () => null }));
vi.mock("@/components/terminal/TerminalDock", () => ({ dockTabClass: () => "" }));
vi.mock("@/lib/prefs", () => ({ setPrefs: vi.fn(), usePrefs: () => ({ panelTerminalOpen: true, panelTerminalHeight: 200 }) }));
vi.mock("@/components/ui/tooltip", () => ({ WithTooltip: ({ children }: { children: import("react").ReactNode }) => children }));
vi.mock("@/lib/api", () => ({ errorMessage: String }));

import type { CloudSessionModel } from "@/lib/cloudSession";
import { CloudTerminalDock } from "./CloudTerminalDock";

const model = (over: Partial<CloudSessionModel>) =>
  ({ workspaceKey: "w1", workspaceName: "dev", terminals: [], connected: true, manage: true, backend: {}, collab: { live: false }, openTerminal: vi.fn(async () => undefined), ...over }) as unknown as CloudSessionModel;
const empty = () => screen.getByTestId("cloud-terminal-dock-empty").textContent;

beforeEach(() => void (mocks.store = { terminals: [], selected: null, listed: false }));
afterEach(cleanup);

it("says it is loading until the workspace has listed its terminals, never that access is view only", () => {
  const { rerender } = render(<CloudTerminalDock cloud={model({ manage: false })} />);
  expect(empty()).toContain("Loading terminals");
  mocks.store = { ...mocks.store, listed: true };
  rerender(<CloudTerminalDock cloud={model({ manage: true })} />);
  expect(empty()).toContain("No terminals open yet.");
  rerender(<CloudTerminalDock cloud={model({ manage: false })} />);
  expect(empty()).toContain("view-only access");
});

it("says a terminal is opening while it is", async () => {
  mocks.store = { ...mocks.store, listed: true };
  let opened = () => {};
  render(<CloudTerminalDock cloud={model({ openTerminal: () => new Promise<void>((resolve) => void (opened = resolve)) })} />);
  fireEvent.click(screen.getByText("New terminal"));
  expect(empty()).toContain("Opening a terminal");
  await act(async () => opened());
  expect(empty()).toContain("No terminals open yet.");
});
