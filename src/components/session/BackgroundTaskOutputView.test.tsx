import { act, cleanup, fireEvent, render as baseRender, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  InlineBackgroundTaskOutput,
  RightPanelBackgroundTaskTab,
  resetKilledBackgroundTasksForTests,
  stripAnsi,
} from "./BackgroundTaskOutputView";
import { api } from "@/lib/api";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

vi.mock("@/lib/api", () => ({
  api: {
    readBackgroundTaskOutput: vi.fn(),
    killBackgroundTask: vi.fn(),
  },
}));

vi.mock("@/lib/terminal", () => ({
  closeTerminal: vi.fn(),
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(api.readBackgroundTaskOutput).mockReset();
  vi.mocked(api.killBackgroundTask).mockReset();
  resetKilledBackgroundTasksForTests();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("BackgroundTaskOutputView", () => {
  it("strips ANSI escape sequences cleanly", () => {
    expect(stripAnsi("\x1B[32mready\x1B[0m on \x1B[1mhttp://localhost:3000\x1B[0m\r\n")).toBe(
      "ready on http://localhost:3000\n",
    );
  });

  it("continuously tails live output and kills the task from the Right Panel view", async () => {
    vi.mocked(api.readBackgroundTaskOutput)
      .mockResolvedValueOnce({
        content: "\x1B[32m> npm run start\x1B[0m\nStarting dev server...\n",
        offset: 42,
        truncated: false,
        running: true,
        outputFile: "/tmp/tasks/bweb1.output",
        command: "npm run start",
      })
      .mockResolvedValueOnce({
        content: "Local: http://localhost:5173/\n",
        offset: 72,
        truncated: false,
        running: true,
        outputFile: "/tmp/tasks/bweb1.output",
        command: "npm run start",
      });
    vi.mocked(api.killBackgroundTask).mockResolvedValueOnce({
      killed: true,
      pids: [4242],
      dismissed: true,
    });

    const onKilled = vi.fn();
    render(
      <RightPanelBackgroundTaskTab
        sessionId="s1"
        tabId="t1"
        active
        onKilled={onKilled}
        task={{
          id: "bweb1",
          label: "Start web app",
          status: "running",
          kind: "shell",
          command: "npm run start",
          outputFile: "/tmp/tasks/bweb1.output",
        }}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId("panel-task-command").textContent).toContain("$ npm run start");
    expect(screen.getByTestId("panel-task-output").textContent).toContain("Starting dev server...");

    // Next poll appends incremental output continuously.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(700);
    });
    expect(api.readBackgroundTaskOutput).toHaveBeenLastCalledWith({
      sessionId: "s1",
      tabId: "t1",
      taskId: "bweb1",
      outputFile: "/tmp/tasks/bweb1.output",
      offset: 42,
    });
    expect(screen.getByTestId("panel-task-output").textContent).toContain("Local: http://localhost:5173/");

    // Clicking Kill terminates the background task and flips status to Stopped.
    await act(async () => {
      fireEvent.click(screen.getByTestId("panel-task-kill-bweb1"));
      await Promise.resolve();
    });
    expect(api.killBackgroundTask).toHaveBeenCalledWith({
      sessionId: "s1",
      tabId: "t1",
      taskId: "bweb1",
      label: "Start web app",
      command: "npm run start",
      cwd: null,
      outputFile: "/tmp/tasks/bweb1.output",
      output: null,
      kind: "shell",
    });
    expect(onKilled).toHaveBeenCalledWith("bweb1");
    expect(screen.getByTestId("panel-task-status").textContent).toBe("Stopped");
  });

  it("renders inline output drawer with Open in panel and Kill controls", async () => {
    vi.mocked(api.readBackgroundTaskOutput).mockResolvedValue({
      content: "listening on :3000\n",
      offset: 19,
      truncated: false,
      running: true,
    });
    const onOpenInPanel = vi.fn();
    const onKill = vi.fn();

    render(
      <InlineBackgroundTaskOutput
        sessionId="s1"
        tabId="t1"
        task={{
          id: "b1",
          label: "Dev server",
          status: "running",
          kind: "shell",
          command: "npm run start",
        }}
        onOpenInPanel={onOpenInPanel}
        onKill={onKill}
      />,
    );

    await act(async () => {
      await Promise.resolve();
    });

    const box = screen.getByTestId("chat-background-task-output-b1");
    expect(box.textContent).toContain("$ npm run start");
    expect(box.textContent).toContain("listening on :3000");

    fireEvent.click(screen.getByTestId("chat-background-task-open-panel-b1"));
    expect(onOpenInPanel).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("chat-background-task-inline-kill-b1"));
    expect(onKill).toHaveBeenCalledTimes(1);
  });
});
