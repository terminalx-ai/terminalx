import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { resetQuickSetupForTests } from "@/lib/quickSetup";
import { EmptyView } from "./EmptyView";
import { WelcomeScreen } from "./WelcomeScreen";

const mocks = vi.hoisted(() => ({
  name: "TerminalX Dev",
  store: {
    sessions: [] as { id: string }[],
    projects: [] as { path: string; name: string; kind?: string }[],
    workspaces: {} as Record<string, unknown[]>,
    harnesses: [] as unknown[],
    loaded: true,
    selectedProject: null as string | null,
    newSessionPreset: null,
    newSessionChat: false,
    newSessionSectionId: null,
    startFromRequest: 0,
    cloudSessionPreset: null,
    machineSessionPreset: null,
  },
}));

vi.mock("@tauri-apps/api/app", () => ({ getName: async () => mocks.name }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: vi.fn(async () => () => {}) }) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(async () => null) }));
vi.mock("@/lib/sessions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sessions")>();
  return {
    ...actual,
    useSessionStore: () => mocks.store,
  };
});

beforeEach(() => {
  mocks.store.sessions = [];
  mocks.store.projects = [];
  resetQuickSetupForTests();
  setPrefs({ onboardingStatus: "pending" });
});
afterEach(cleanup);

it.each(["TerminalX", "TerminalX Dev", "TerminalX Legacy"])("uses the build name %s", async (name) => {
  mocks.name = name;
  render(<EmptyView branded guidance="Welcome" />);
  expect(await screen.findByRole("heading", { level: 1, name })).toBeTruthy();
  expect(screen.getByTestId("home-radial-glow")).toBeTruthy();
});

it("renders the unified calm Home / New Session composer instead of the legacy welcome card", () => {
  mocks.store.projects = [{ path: "/tmp/demo-workspace", name: "demo-workspace", kind: "git" }];
  render(<TooltipProvider><WelcomeScreen /></TooltipProvider>);
  expect(screen.getByTestId("home-radial-glow")).toBeTruthy();
  expect(screen.getByTestId("home-emblem")).toBeTruthy();
  expect(screen.getByRole("heading", { level: 1, name: "What should we build today?" })).toBeTruthy();
  expect(screen.getByTestId("project-chip").textContent).toContain("demo-workspace");
  expect(screen.getByPlaceholderText("Ask anything, @ to mention, / for actions")).toBeTruthy();
  expect(screen.queryByText("Add a project to begin.")).toBeNull();
  expect(screen.queryByLabelText("Keyboard shortcuts")).toBeNull();
});

it("shows Add project in the tray pill when no projects exist yet", () => {
  render(<TooltipProvider><WelcomeScreen /></TooltipProvider>);
  expect(screen.getByTestId("project-chip").textContent).toContain("Add project");
  expect(screen.getByTestId("new-session-add-context")).toBeTruthy();
  expect(screen.getByTestId("agent-menu")).toBeTruthy();
  expect(screen.getByTestId("new-session-create")).toBeTruthy();
});

it("shows a skippable first-run Quick Setup banner when pending with no projects, and never nags after dismissal", () => {
  render(<TooltipProvider><WelcomeScreen /></TooltipProvider>);
  expect(screen.getByTestId("welcome-quick-setup-banner")).toBeTruthy();

  fireEvent.click(screen.getByTestId("welcome-dismiss-quick-setup"));
  expect(getPrefs().onboardingStatus).toBe("dismissed");
  expect(screen.queryByTestId("welcome-quick-setup-banner")).toBeNull();
});

it("never nags returning users who already have projects or completed onboarding", () => {
  mocks.store.projects = [{ path: "/tmp/demo-workspace", name: "demo-workspace", kind: "git" }];
  render(<TooltipProvider><WelcomeScreen /></TooltipProvider>);
  expect(screen.queryByTestId("welcome-quick-setup-banner")).toBeNull();

  cleanup();
  mocks.store.projects = [];
  setPrefs({ onboardingStatus: "completed" });
  render(<TooltipProvider><WelcomeScreen /></TooltipProvider>);
  expect(screen.queryByTestId("welcome-quick-setup-banner")).toBeNull();
});

it("opens QuickSetupFlow directly when clicking Quick setup in the first-run banner", () => {
  render(<TooltipProvider><WelcomeScreen /></TooltipProvider>);
  fireEvent.click(screen.getByTestId("welcome-open-quick-setup"));
  expect(screen.getByTestId("quick-setup-dialog")).toBeTruthy();
});
