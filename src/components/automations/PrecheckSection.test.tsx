import { useState } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AutomationInput, AutomationPrecheck, PrecheckTrial } from "@/types/automations";

const { tryPrecheck } = vi.hoisted(() => ({ tryPrecheck: vi.fn() }));
vi.mock("@/lib/api", () => ({
  automationsApi: { tryPrecheck },
  errorMessage: (cause: unknown) => (cause instanceof Error ? cause.message : String(cause)),
}));
vi.mock("@/components/machines/MachineHostError", () => ({
  MachineHostError: ({ error, onRestarted }: { error: string; onRestarted: () => void }) => (
    <div role="alert" data-testid="machine-host-error">
      <span>{error}</span>
      <button type="button" onClick={onRestarted}>Restart host</button>
    </div>
  ),
}));

const { PRECHECK_DEFAULT_TIMEOUT, PRECHECK_MAX_TIMEOUT, PrecheckSection, precheckReady } = await import("./PrecheckSection");

function baseInput(overrides: Partial<AutomationInput> = {}): AutomationInput {
  return {
    name: "PR watch",
    enabled: true,
    projectPath: "/repo",
    harness: "claude",
    model: "sonnet",
    effort: null,
    mode: "bypassPermissions",
    prompt: "Check PRs.",
    workspace: "newWorktree",
    sessionId: null,
    reuseSession: false,
    archiveOnComplete: true,
    keepLatestRunVisible: false,
    baseRef: null,
    schedule: { kind: "preset", preset: "weekdays", hour: 9, minute: 0, weekdays: ["MO"], timezone: "UTC", dtstart: "2026-09-01T09:00:00Z" },
    precheck: null,
    missedRunGraceMinutes: 60,
    runTimeoutMinutes: null,
    issueTrigger: null,
    eventTrigger: null,
    ...overrides,
  };
}

function Harness({ initial = null, inputOverrides = {}, onTry, where }: {
  initial?: AutomationPrecheck | null;
  inputOverrides?: Partial<AutomationInput>;
  onTry?: (precheck: AutomationPrecheck) => Promise<PrecheckTrial>;
  where?: string;
}) {
  const [precheck, setPrecheck] = useState<AutomationPrecheck | null>(initial);
  return <PrecheckSection input={baseInput({ ...inputOverrides, precheck })} onChange={setPrecheck} onTry={onTry} where={where} />;
}

beforeEach(() => tryPrecheck.mockReset());
afterEach(cleanup);

describe("PrecheckSection standalone", () => {
  it("validates precheckReady and toggles default timeout", () => {
    expect(precheckReady(null)).toBe(true);
    expect(precheckReady({ command: "   ", timeoutSeconds: 30 })).toBe(false);
    expect(precheckReady({ command: "echo hi", timeoutSeconds: 30 })).toBe(true);

    render(<Harness />);
    fireEvent.click(screen.getByRole("switch", { name: "Run a first check" }));
    expect((screen.getByRole("spinbutton", { name: "Timeout (seconds)" }) as HTMLInputElement).value).toBe(String(PRECHECK_DEFAULT_TIMEOUT));
    expect((screen.getByRole("button", { name: /Try it/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("clamps timeout between 1 and PRECHECK_MAX_TIMEOUT and restores on blur when cleared", () => {
    render(<Harness initial={{ command: "git status -s", timeoutSeconds: 30 }} />);
    const timeout = screen.getByRole("spinbutton", { name: "Timeout (seconds)" }) as HTMLInputElement;
    fireEvent.change(timeout, { target: { value: "9999" } });
    fireEvent.blur(timeout);
    expect(timeout.value).toBe(String(PRECHECK_MAX_TIMEOUT));

    fireEvent.change(timeout, { target: { value: "" } });
    expect(timeout.value).toBe("");
    fireEvent.blur(timeout);
    expect(timeout.value).toBe(String(PRECHECK_MAX_TIMEOUT));
  });

  it("disables Try it when existing-session workspace has no session selected", () => {
    render(<Harness initial={{ command: "echo ok", timeoutSeconds: 20 }} inputOverrides={{ workspace: "session", sessionId: null }} />);
    expect((screen.getByRole("button", { name: /Try it/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Runs in the chosen session's folder.")).toBeTruthy();
  });

  it("uses custom onTry and MachineHostError restart recovery for bot duties", async () => {
    const onTry = vi.fn()
      .mockRejectedValueOnce(new Error("Host offline"))
      .mockResolvedValueOnce({
        outcome: "proceed",
        reason: null,
        result: { exitCode: 0, stdoutTail: "2 PRs ready", stderrTail: "", truncated: false, timedOut: false, durationMs: 240 },
      });
    render(<Harness initial={{ command: "./duty-check.sh", timeoutSeconds: 25 }} onTry={onTry} where="Runs on remote host." />);
    expect(screen.getByText("Runs on remote host.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Try it/ }));
    expect(await screen.findByTestId("machine-host-error")).toBeTruthy();
    expect(screen.getByText("Host offline")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Restart host" }));
    const result = await screen.findByRole("status", { name: "First check result" });
    expect(result.textContent).toContain("Proceeds");
    expect(result.textContent).toContain("2 PRs ready");
    expect(onTry).toHaveBeenCalledTimes(2);
    expect(tryPrecheck).not.toHaveBeenCalled();
  });

  it("renders inline alert when default tryPrecheck fails", async () => {
    tryPrecheck.mockRejectedValueOnce(new Error("Permission denied"));
    render(<Harness initial={{ command: "./check.sh", timeoutSeconds: 15 }} />);
    fireEvent.click(screen.getByRole("button", { name: /Try it/ }));
    expect((await screen.findByRole("alert")).textContent).toContain("Permission denied");
    await waitFor(() => expect((screen.getByRole("button", { name: /Try it/ }) as HTMLButtonElement).disabled).toBe(false));
  });
});
