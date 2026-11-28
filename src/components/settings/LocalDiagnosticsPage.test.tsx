import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  save: vi.fn(),
  copyText: vi.fn(async () => {}),
  openSettingRow: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: mocks.save }));
vi.mock("@/lib/clipboard", () => ({ copyText: mocks.copyText }));
vi.mock("@/lib/settingsLinks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/settingsLinks")>()),
  openSettingRow: mocks.openSettingRow,
}));

import { LocalDiagnosticsPage } from "./LocalDiagnosticsPage";

const sampleReport = {
  collectedAt: 1_790_000_000_000,
  elapsedMs: 48,
  app: { version: "0.2.43", build: "release-aarch64", identifier: "com.terminalx.next" },
  os: { platform: "macos", version: "macOS 15.2 (24C101)", arch: "aarch64" },
  paths: {
    terminalxHome: "/Users/dev/.raccoon",
    worktreeDir: ".worktrees",
    logsDir: "/Users/dev/Library/Logs/com.terminalx.next",
  },
  controlSocket: { path: "/Users/dev/.raccoon/run/hooks.sock", state: "listening" },
  agents: [
    {
      id: "claude",
      name: "Claude Code",
      binary: "claude",
      status: "found",
      path: "/opt/homebrew/bin/claude",
      version: "2.1.314 (Claude Code)",
      customExecutable: false,
      installHint: "curl -fsSL https://claude.ai/install.sh | bash",
    },
    {
      id: "codex",
      name: "Codex",
      binary: "codex",
      status: "not found",
      path: null,
      version: null,
      customExecutable: false,
      installHint: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
    },
  ],
  recentErrors: [
    { source: "desktop.log", level: "error", message: "2026-11-28 ERROR failed to attach socket [redacted]" },
  ],
  healthChecks: [
    {
      id: "agents",
      title: "Agents",
      checks: [
        { id: "agent.claude", label: "Claude Code", status: "ok", summary: "2.1.314 (Claude Code)", detail: "/opt/homebrew/bin/claude" },
        {
          id: "agent.codex",
          label: "Codex",
          status: "warn",
          summary: "not found",
          detail: "Binary `codex` was not found on PATH.",
          fixAction: { label: "Open Agents settings", kind: "open-settings", target: "agents.setup" },
        },
      ],
    },
    {
      id: "relay-cloud",
      title: "Relay and cloud",
      checks: [{ id: "cloud.account", label: "TerminalX account", status: "info", summary: "Signed out (local-only mode)" }],
    },
    {
      id: "git-github",
      title: "Git and GitHub",
      checks: [{ id: "git.cli", label: "Git", status: "ok", summary: "git version 2.47.0" }],
    },
    {
      id: "this-mac",
      title: "This Mac",
      checks: [
        {
          id: "host.fullDiskAccess",
          label: "Full Disk Access",
          status: "warn",
          summary: "Not granted",
          detail: "Required to inspect protected folders.",
          fixAction: { label: "Open System Settings", kind: "open-system-settings", target: "full-disk-access" },
        },
      ],
    },
  ],
  environment: { PATH: "/opt/homebrew/bin:/usr/bin", SHELL: "/bin/zsh" },
};

beforeEach(() => {
  mocks.invoke.mockReset();
  mocks.save.mockReset();
  mocks.copyText.mockReset().mockResolvedValue(undefined);
  mocks.openSettingRow.mockReset();
  mocks.invoke.mockImplementation(async (command: string) => {
    if (command === "local_diagnostics_report") return sampleReport;
    if (command === "local_diagnostics_export_json") return JSON.stringify({ format: "terminalx-local-diagnostics", v: 1 });
    if (command === "local_diagnostics_save_export") return undefined;
    if (command === "local_diagnostics_open_logs_folder") return sampleReport.paths.logsDir;
    if (command === "open_full_disk_access_settings") return undefined;
    return undefined;
  });
});

afterEach(() => {
  cleanup();
});

describe("LocalDiagnosticsPage (PRO-142)", () => {
  it("renders local facts, missing agents as 'not found', grouped health checks, and recent log errors", async () => {
    const onBack = vi.fn();
    render(<LocalDiagnosticsPage onBack={onBack} />);

    await screen.findByText("0.2.43");
    expect(screen.getByText(/macOS 15\.2/)).toBeTruthy();
    expect(screen.getByText("/Users/dev/.raccoon/run/hooks.sock")).toBeTruthy();
    expect(screen.getByText("/Users/dev/.raccoon")).toBeTruthy();
    expect(screen.getByText(".worktrees")).toBeTruthy();

    const agentsSection = screen.getByRole("region", { name: "Agent binaries" });
    expect(within(agentsSection).getByText("2.1.314 (Claude Code)")).toBeTruthy();
    expect(within(agentsSection).getByText("not found")).toBeTruthy();

    expect(screen.getByTestId("health-group-agents")).toBeTruthy();
    expect(screen.getByTestId("health-group-relay-cloud")).toBeTruthy();
    expect(screen.getByTestId("health-group-git-github")).toBeTruthy();
    expect(screen.getByTestId("health-group-this-mac")).toBeTruthy();
    expect(screen.getByText(/failed to attach socket \[redacted\]/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open System Settings" }));
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("open_full_disk_access_settings"));

    fireEvent.click(screen.getByRole("button", { name: "Open Agents settings" }));
    expect(mocks.openSettingRow).toHaveBeenCalledWith("agents.setup");

    fireEvent.click(screen.getByRole("button", { name: "Back to About" }));
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("supports Run checks again, Copy redacted report, Export JSON, and Open logs folder", async () => {
    mocks.save.mockResolvedValue("/tmp/terminalx-diagnostics.json");
    render(<LocalDiagnosticsPage />);

    await screen.findByText("0.2.43");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Run checks again" }));
    });
    expect(mocks.invoke.mock.calls.filter(([cmd]) => cmd === "local_diagnostics_report")).toHaveLength(2);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy redacted report" }));
    });
    expect(mocks.invoke).toHaveBeenCalledWith("local_diagnostics_export_json");
    expect(mocks.copyText).toHaveBeenCalledWith(JSON.stringify({ format: "terminalx-local-diagnostics", v: 1 }));
    expect(screen.getByText(/Copied redacted JSON report/)).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Export JSON" }));
    });
    expect(mocks.invoke).toHaveBeenCalledWith("local_diagnostics_save_export", { path: "/tmp/terminalx-diagnostics.json" });
    expect(screen.getByText(/Saved redacted report to \/tmp\/terminalx-diagnostics\.json/)).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open logs folder" }));
    });
    expect(mocks.invoke).toHaveBeenCalledWith("local_diagnostics_open_logs_folder");
  });
});
