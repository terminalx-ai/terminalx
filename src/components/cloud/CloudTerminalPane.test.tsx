import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { dragDropListener } = vi.hoisted(() => ({ dragDropListener: vi.fn() }));
vi.mock("@tauri-apps/api/webview", () => ({ getCurrentWebview: () => ({ onDragDropEvent: dragDropListener }) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@/lib/terminalWebgl", () => ({ showWebgl: vi.fn(), hideWebgl: vi.fn() }));
vi.mock("@/lib/api", () => ({ pty: {} }));
vi.mock("@/lib/cloudPeople", () => ({ usePeople: () => () => "Someone" }));

import { CloudTerminalPane, dropRefusal } from "./CloudTerminalPane";
import { resetCloudTerminals, syncCloudTerminals, type CloudTerminal } from "@/lib/cloudTerminals";
import { disposeInstance, type TerminalInstance } from "@/lib/terminal";

const terminal = (fields: Partial<CloudTerminal> = {}): CloudTerminal => ({
  id: "cloud:w1:pty1",
  ptyId: "pty1",
  number: 1,
  title: "Terminal 1",
  epoch: "e1",
  pid: 1,
  exited: false,
  exitCode: null,
  control: "you",
  controllerId: null,
  cols: 80,
  rows: 24,
  gone: null,
  inputError: null,
  sessionId: null,
  tabId: null,
  live: false,
  ...fields,
});

describe("what a cloud terminal refuses by drag and drop", () => {
  it("never takes a file, even from the person controlling it, but takes their text", () => {
    const refusal = dropRefusal(terminal(), true);
    expect(refusal.files).toMatch(/can't be dropped on a cloud terminal/);
    expect(refusal.text).toBeUndefined();
  });

  it("takes nothing from someone who is watching", () => {
    const watching = dropRefusal(terminal({ control: "other" }), true);
    expect(watching.files).toBe("You are watching this terminal. Take control to drop into it.");
    expect(watching.text).toBe(watching.files);
  });

  it("takes nothing from a viewer", () => {
    const viewer = dropRefusal(terminal({ control: "other" }), false);
    expect(viewer.files).toBe("View only: you cannot drop into this terminal.");
    expect(viewer.text).toBe(viewer.files);
  });

  it("takes nothing once it has ended", () => {
    for (const ended of [terminal({ exited: true }), terminal({ gone: "closed" })]) {
      const refusal = dropRefusal(ended, true);
      expect(refusal.files).toBe("This terminal has ended. Nothing can be dropped on it.");
      expect(refusal.text).toBe(refusal.files);
    }
  });
});

describe("a file dropped on a cloud terminal", () => {
  const write = vi.fn(async () => undefined);
  const paste = vi.fn();
  const base = (): TerminalInstance => {
    const term = { options: {}, focus: vi.fn(), dispose: vi.fn(), paste, onData: vi.fn(), onBinary: vi.fn(), onResize: vi.fn(), cols: 80, rows: 24 };
    return { el: document.createElement("div"), term, fit: {} } as never;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    dragDropListener.mockResolvedValue(vi.fn());
    disposeInstance("cloud:w1:pty1");
  });
  afterEach(cleanup);

  it.each([
    ["the controller", terminal(), true, /can't be dropped on a cloud terminal/],
    ["a viewer", terminal({ control: "other" }), false, /View only: you cannot drop/],
  ])("types no local path for %s and says why", async (_who, item, mayControl, reason) => {
    render(<CloudTerminalPane workspace="w1" terminal={item} client={{ write } as never} connected manage={mayControl} base={base} />);
    await waitFor(() => expect(dragDropListener).toHaveBeenCalledOnce());
    document.elementFromPoint = () => screen.getByTestId("terminal-drop-target");
    const onDrag = dragDropListener.mock.calls[0][0];
    await act(() => onDrag({ payload: { type: "drop", paths: ["/Users/me/secret.txt"], position: { x: 1, y: 1 } } }));
    expect(paste).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toMatch(reason);
  });

  it("routes terminal takeControl RPCs through unifiedClient.request and renders errors with semantic text-destructive", async () => {
    resetCloudTerminals();
    const legacyCall = vi.fn(async () => {
      throw new Error("legacy call should not run when unifiedClient is active");
    });
    const syncClient = {
      listPtys: vi.fn(async () => ({
        terminals: [
          {
            ptyId: "pty1",
            number: 1,
            epoch: "e1",
            pid: 1,
            cwd: "",
            cols: 80,
            rows: 24,
            createdAt: 1,
            offset: 0,
            exited: false,
            exitCode: null,
            control: "other",
          },
        ],
      })),
      attachPty: vi.fn(async () => ({ snapshot: new Uint8Array(), offset: 0, cols: 80, rows: 24, epoch: "e1", exited: false, exitCode: null, control: "other", detach: vi.fn() })),
      onNotification: () => () => undefined,
      onState: () => () => undefined,
      call: legacyCall,
      controlPty(this: { call: (method: string, params?: Record<string, unknown>) => Promise<unknown> }, ptyId: string, cols?: number, rows?: number) {
        return this.call("pty.control", { ptyId, cols, rows });
      },
    };
    const fitBase = (): TerminalInstance => {
      const term = { options: {}, focus: vi.fn(), dispose: vi.fn(), paste, onData: vi.fn(), onBinary: vi.fn(), onResize: vi.fn(), cols: 80, rows: 24 };
      return { el: document.createElement("div"), term, fit: { proposeDimensions: () => ({ cols: 100, rows: 30 }) } } as never;
    };
    const synced = await syncCloudTerminals("w1", syncClient as never, fitBase);
    const watching = synced[0]!;

    const unifiedRequest = vi.fn().mockRejectedValueOnce(new Error("control_denied"));
    const unifiedClient = { request: unifiedRequest } as unknown as import("@/lib/unifiedWorkspace").WorkspaceRpcClient;

    render(
      <CloudTerminalPane
        workspace="w1"
        terminal={watching}
        client={syncClient as never}
        unifiedClient={unifiedClient}
        connected
        manage
        base={fitBase}
      />,
    );

    expect(screen.getByTestId("cloud-terminal").getAttribute("data-unified-bridge")).toBe("active");
    fireEvent.click(screen.getByRole("button", { name: "Take control" }));

    await waitFor(() => expect(unifiedRequest).toHaveBeenCalledWith("pty.control", { ptyId: "pty1", cols: 100, rows: 30 }));
    expect(legacyCall).not.toHaveBeenCalled();

    const err = await screen.findByText("You could not take control: it did not go through. Try again.");
    expect(err.className).toContain("text-destructive");
    expect(err.className).not.toContain("text-red-500");
    resetCloudTerminals();
  });

  it("shows the cloud shell title and Clear button, and hides Clear on agent tab terminals", () => {
    const { rerender } = render(
      <CloudTerminalPane
        workspace="w1"
        terminal={terminal({ title: "Terminal 2", tabId: null })}
        client={{ write } as never}
        connected
        manage
        base={base}
      />,
    );
    expect(screen.getByTestId("terminal-title").textContent).toContain("Terminal 2");
    expect(screen.getByRole("button", { name: /Clear/i })).toBeTruthy();

    rerender(
      <CloudTerminalPane
        workspace="w1"
        terminal={terminal({ id: "cloud:w1:agent1", ptyId: "agent1", title: "Agent", tabId: "tab-1" })}
        client={{ write } as never}
        connected
        manage
        base={base}
      />,
    );
    expect(screen.getByTestId("terminal-title").textContent).toContain("Agent");
    expect(screen.queryByRole("button", { name: /Clear/i })).toBeNull();
    disposeInstance("cloud:w1:agent1");
  });

  it("forwards visible={false} to TerminalView without attaching drag drop", () => {
    render(
      <CloudTerminalPane
        workspace="w1"
        terminal={terminal()}
        client={{ write } as never}
        connected
        manage
        visible={false}
        focused={false}
        base={base}
      />,
    );
    expect(dragDropListener).not.toHaveBeenCalled();
  });
});

describe("a shell that ended", () => {
  const base = (): TerminalInstance => ({ el: document.createElement("div"), term: { options: {}, focus: vi.fn(), dispose: vi.fn(), paste: vi.fn(), onData: vi.fn(), onBinary: vi.fn(), onResize: vi.fn(), cols: 80, rows: 24 }, fit: {} }) as never;
  const pane = (item: CloudTerminal, onRestart?: () => Promise<void>) =>
    render(<CloudTerminalPane workspace="w1" terminal={item} client={{} as never} connected manage base={base} onRestart={onRestart} />);

  beforeEach(() => {
    dragDropListener.mockResolvedValue(vi.fn());
    disposeInstance("cloud:w1:pty1");
  });
  afterEach(cleanup);

  it("offers a new one in its place", async () => {
    const restart = vi.fn(async () => undefined);
    pane(terminal({ exited: true, exitCode: 1 }), restart);
    expect(screen.getByTestId("cloud-terminal-notice").textContent).toBe("The shell exited with code 1.");
    await act(async () => screen.getByRole("button", { name: "Restart shell" }).click());
    expect(restart).toHaveBeenCalledOnce();
  });

  it("offers nothing to someone who cannot open one, or while the shell runs", () => {
    pane(terminal({ exited: true }));
    expect(screen.queryByRole("button", { name: "Restart shell" })).toBeNull();
    cleanup();
    pane(terminal(), vi.fn(async () => undefined));
    expect(screen.queryByRole("button", { name: "Restart shell" })).toBeNull();
  });
});
