import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RepoSetupReport } from "@/types/repoSetup";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  copyText: vi.fn(async () => {}),
  openNewSessionWithPrompt: vi.fn(),
  startSessionIn: vi.fn(),
  openProjectOverview: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, convertFileSrc: (path: string) => path }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));
vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(), revealItemInDir: vi.fn() }));
vi.mock("@/lib/clipboard", () => ({ copyText: mocks.copyText }));
vi.mock("@/lib/sessions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sessions")>();
  return {
    ...actual,
    openNewSessionWithPrompt: mocks.openNewSessionWithPrompt,
    startSessionIn: mocks.startSessionIn,
    openProjectOverview: mocks.openProjectOverview,
  };
});

const { RepoSetupView } = await import("./RepoSetupView");
const store = await import("@/lib/sessions");

const report: RepoSetupReport = {
  projectName: "webapp",
  projectPath: "/repos/webapp",
  defaultBranch: "main",
  lead: "Agents can run and test this project. One check still needs a key.",
  github: {
    connected: true,
    repo: "acme/webapp",
    ghInstalled: true,
    ghAuthenticated: true,
    summary: "acme/webapp",
  },
  workSource: {
    connected: true,
    sources: ["Linear", "GitHub Issues"],
    summary: "Linear · GitHub Issues",
  },
  checks: [
    { id: "start", kind: "startApp", label: "Start the app", detail: "pnpm dev", status: "Works", tone: "done", ready: true },
    { id: "tests", kind: "runTests", label: "Run the tests", detail: "pnpm vitest run", status: "148 passed", tone: "done", ready: true, passedCount: 148 },
    { id: "sign-in", kind: "signIn", label: "Sign in", detail: "demo account", status: "Works", tone: "done", ready: true },
    {
      id: "secret:STRIPE_SECRET_KEY",
      kind: "secret",
      label: "Stripe",
      detail: "STRIPE_SECRET_KEY",
      status: "Needs a test key",
      note: "You can add this later",
      envKey: "STRIPE_SECRET_KEY",
      tone: "attention",
      ready: false,
    },
  ],
  missingSecretsCount: 1,
  steps: [
    { id: "github", title: "Connect GitHub", summary: "acme/webapp", state: "done" },
    { id: "work-source", title: "Choose where work comes from", summary: "Linear · GitHub Issues", state: "done" },
    { id: "verify", title: "Check that it runs", summary: "1 check needs a key", state: "now" },
    { id: "first-task", title: "Start a first task", summary: "Ready when you are", state: "later" },
  ],
  agentsMdSection: "## How to run and verify\n\n- Start the app: `pnpm dev`\n- Run the tests: `pnpm vitest run`\n",
  agentsMdDiff: "--- a/AGENTS.md\n+++ b/AGENTS.md\n@@ -1,2 +1,5 @@\n # Webapp\n+## How to run and verify\n+- Start the app: `pnpm dev`\n+- Run the tests: `pnpm vitest run`\n",
  agentsMdExists: true,
  verifyJson: '{\n  "startCommand": "pnpm dev",\n  "testCommand": "pnpm vitest run",\n  "lastTestPassedCount": 148\n}\n',
  verifyJsonDiff: "--- /dev/null\n+++ b/.terminalx/verify.json\n",
  setupPrompt: "Inspect /repos/webapp and update AGENTS.md with ## How to run and verify.",
  statusCommand: "terminalx setup status --project /repos/webapp --md",
};

beforeEach(async () => {
  mocks.copyText.mockClear();
  mocks.openNewSessionWithPrompt.mockClear();
  mocks.startSessionIn.mockClear();
  mocks.openProjectOverview.mockClear();
  mocks.invoke.mockReset().mockImplementation(async (command: string) => {
    if (command === "list_projects") return { projects: [{ path: "/repos/webapp", name: "webapp", kind: "git" }], lastSelected: null };
    if (command === "list_sessions") return [];
    if (command === "repo_setup_status") return report;
    if (command === "repo_setup_save_secret") {
      return {
        ...report,
        lead: "Agents can run and test this project. Everything is ready for a first task.",
        missingSecretsCount: 0,
        checks: report.checks.filter((check) => check.kind !== "secret"),
      };
    }
    return undefined;
  });
  await act(async () => { await store.bootSessions(); });
});
afterEach(cleanup);

const show = () => render(<TooltipProvider><RepoSetupView path="/repos/webapp" /></TooltipProvider>);

describe("Set up repository page", () => {
  it("renders Set up <project>, dynamic lead, overflow menu commands without a command banner, and one solid primary button", async () => {
    const { container } = show();
    expect(await screen.findByText("Agents can run and test this project. One check still needs a key.")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Set up webapp" })).toBeTruthy();

    // Never use the word "Onboard" or "Onboarding" in UI copy.
    expect(container.textContent?.toLowerCase()).not.toContain("onboard");

    // No command banner on the page; copy actions live in the overflow menu.
    expect(screen.queryByText("terminalx setup status --project /repos/webapp --md")).toBeNull();

    // Exactly one solid button on the page: Open pull request.
    const solidButtons = container.querySelectorAll(".tx-control-solid");
    expect(solidButtons).toHaveLength(1);
    expect(solidButtons[0]?.textContent?.trim()).toBe("Open pull request");

    // Open overflow menu and copy setup prompt / status command.
    fireEvent.pointerDown(screen.getByRole("button", { name: "More setup actions" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy setup prompt" }));
    expect(mocks.copyText).toHaveBeenCalledWith(report.setupPrompt);

    fireEvent.pointerDown(screen.getByRole("button", { name: "More setup actions" }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Copy status command" }));
    expect(mocks.copyText).toHaveBeenCalledWith(report.statusCommand);
  });

  it("shows four connected steps with Check that it runs open, Facts checks, collapsed AGENTS.md fold, and allows reopening finished steps", async () => {
    show();
    expect(await screen.findByText("Start the app")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Set up webapp" })).toBeTruthy();

    // Steps 1 & 2 are finished and muted with their summaries, without Ready/Edit badges.
    expect(screen.getByRole("button", { name: "Connect GitHub" })).toBeTruthy();
    expect(screen.getAllByText("acme/webapp").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Choose where work comes from" })).toBeTruthy();
    expect(screen.getAllByText("Linear · GitHub Issues").length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Open on GitHub" })).toBeNull();
    expect(screen.queryByText("Ready")).toBeNull();
    expect(screen.queryByText("Edit")).toBeNull();

    // Step 3 is open with Facts list and missing secret row.
    expect(screen.getByText("Start the app")).toBeTruthy();
    expect(screen.getByText("pnpm dev")).toBeTruthy();
    expect(screen.getByText("Run the tests")).toBeTruthy();
    expect(screen.getByText("pnpm vitest run")).toBeTruthy();
    expect(screen.getByText("148 passed")).toBeTruthy();
    expect(screen.getByText("Sign in")).toBeTruthy();
    expect(screen.getByText("demo account")).toBeTruthy();
    expect(screen.getByText("Stripe")).toBeTruthy();
    expect(screen.getByText("Needs a test key")).toBeTruthy();
    expect(screen.getByText(/You can add this later/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add secret" })).toBeTruthy();

    // Collapsed AGENTS.md diff fold hides the diff until unfolded.
    const fold = screen.getByRole("button", { name: "See what will be added to AGENTS.md" });
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("+## How to run and verify")).toBeNull();
    fireEvent.click(fold);
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("+## How to run and verify")).toBeTruthy();

    // Pressing a finished step reopens it.
    fireEvent.click(screen.getByRole("button", { name: "Connect GitHub" }));
    expect(screen.getByRole("button", { name: "Open on GitHub" })).toBeTruthy();
  });

  it("saves a missing secret through the dialog and updates the live checks", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Add secret" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/STRIPE_SECRET_KEY/)).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText("Test key value"), { target: { value: "sk_test_example" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save to .env.local" }));

    expect(await screen.findByText("Agents can run and test this project. Everything is ready for a first task.")).toBeTruthy();
    expect(mocks.invoke).toHaveBeenCalledWith("repo_setup_save_secret", {
      projectPath: "/repos/webapp",
      key: "STRIPE_SECRET_KEY",
      value: "sk_test_example",
    });
  });

  it("starts a session to open a pull request when clicking Open pull request", async () => {
    show();
    expect(await screen.findByText("Start the app")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open pull request" }));
    expect(mocks.openNewSessionWithPrompt).toHaveBeenCalledOnce();
    const [prompt, options] = mocks.openNewSessionWithPrompt.mock.calls[0] as [string, { projectPath?: string }];
    expect(options.projectPath).toBe("/repos/webapp");
    expect(prompt).toContain("AGENTS.md");
  });
});
