import { act, cleanup, fireEvent, render as baseRender, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { MutableRefObject } from "react";
import type { CloudSessionModel } from "@/lib/cloudSession";
import type { VncActions, VncFitMode, VncQuality, VncState } from "@/components/computer/VncView";
import { CloudDesktopPane, formatGapMs } from "./CloudDesktopPane";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof baseRender>[0], options?: Parameters<typeof baseRender>[1]) => baseRender(ui, { wrapper: TooltipProvider, ...options });

const fixture = vi.hoisted(() => ({
  fail: null as ((error: unknown) => void) | null,
  onMetrics: null as ((metrics: Record<string, unknown>) => void) | null,
  onCloseReason: null as ((reason: string) => void) | null,
  onClipboardFallback: null as ((text: string) => void) | null,
  onDesktopSize: null as ((size: { width: number; height: number } | null) => void) | null,
  opens: [] as boolean[],
  pasteText: vi.fn(),
  sendCtrlAltDel: vi.fn(),
  releaseModifiers: vi.fn(),
  focus: vi.fn(),
  captureScreenshot: vi.fn(async () => "data:image/png;base64,iVBORw0KGgo="),
  sendBrowserScreenshotToComposer: vi.fn(async () => ({ tabId: "tab-1", prompt: "shot", storedPath: null })),
  writeRemoteFile: vi.fn(async () => ({ etag: "e1", version: "1", size: 4 })),
  copyText: vi.fn(async () => undefined),
}));

vi.mock("@/lib/browserAnnotations", () => ({
  sendBrowserScreenshotToComposer: fixture.sendBrowserScreenshotToComposer,
}));

vi.mock("@/lib/sessions", () => ({
  getSessions: () => ({ selectedSessionId: "sess-cloud" }),
}));

vi.mock("@terminalx/portable/workspaceFiles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@terminalx/portable/workspaceFiles")>()),
  writeRemoteFile: fixture.writeRemoteFile,
}));

vi.mock("@/lib/clipboard", () => ({
  copyText: fixture.copyText,
}));

vi.mock("@/lib/cloudDesktopChannel", () => ({
  CloudDesktopChannel: class {
    constructor(
      _client: unknown,
      control: boolean,
      fail: (error: unknown) => void,
      options?: { onMetrics?: (m: Record<string, unknown>) => void; onCloseReason?: (r: string) => void },
    ) {
      fixture.opens.push(control);
      fixture.fail = fail;
      fixture.onMetrics = options?.onMetrics ?? null;
      fixture.onCloseReason = options?.onCloseReason ?? null;
    }
  },
}));

vi.mock("@/components/computer/VncView", () => ({
  VncView: ({ attempt, control, resizeSession, fitMode, quality, onState, onFocusChange, onDesktopSize, onClipboardFallback, actionsRef, openChannel }: {
    attempt: number;
    control: boolean;
    resizeSession?: boolean;
    fitMode?: VncFitMode;
    quality?: VncQuality;
    onState: (state: VncState) => void;
    onFocusChange?: (focused: boolean) => void;
    onDesktopSize?: (size: { width: number; height: number } | null) => void;
    onClipboardFallback?: (text: string) => void;
    actionsRef?: MutableRefObject<VncActions | null>;
    openChannel: () => unknown;
  }) => {
    fixture.onClipboardFallback = onClipboardFallback ?? null;
    fixture.onDesktopSize = onDesktopSize ?? null;
    if (actionsRef) {
      actionsRef.current = {
        pasteText: fixture.pasteText,
        sendCtrlAltDel: fixture.sendCtrlAltDel,
        releaseModifiers: fixture.releaseModifiers,
        focus: fixture.focus,
        captureScreenshot: fixture.captureScreenshot,
      };
    }
    return <div
      data-testid="fixture-vnc"
      data-attempt={attempt}
      data-control={control}
      data-resize={resizeSession ? "true" : "false"}
      data-fit={fitMode ?? "fit"}
      data-quality={quality ?? "sharp"}
    >
      <button type="button" onClick={() => { openChannel(); onState("connected"); }}>Connected</button>
      <button type="button" onClick={() => onState("disconnected")}>Drop widget</button>
      <button type="button" onClick={() => onFocusChange?.(true)}>Focus canvas</button>
      <button type="button" onClick={() => onFocusChange?.(false)}>Blur canvas</button>
    </div>;
  },
}));

afterEach(() => {
  cleanup();
  fixture.fail = null;
  fixture.onMetrics = null;
  fixture.onCloseReason = null;
  fixture.onClipboardFallback = null;
  fixture.onDesktopSize = null;
  fixture.opens.length = 0;
  fixture.pasteText.mockReset();
  fixture.sendCtrlAltDel.mockReset();
  fixture.releaseModifiers.mockReset();
  fixture.focus.mockReset();
  fixture.writeRemoteFile.mockClear();
  fixture.copyText.mockClear();
});

const client = {
  connection: { state: "connected" },
  hasCapability: () => true,
} as unknown as CloudSessionModel["client"];

it("shows connecting, watch-only and disconnected states, and allows an explicit retry", () => {
  const reconnect = vi.fn();
  render(<CloudDesktopPane client={client} asleep={false} control={false} onReconnect={reconnect} />);
  expect(screen.getByRole("status").textContent).toBe("Connecting…");
  expect(screen.getByText("You need edit access to use the cloud desktop")).toBeTruthy();
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("false");
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));
  expect(screen.queryByRole("status")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Drop widget" }));
  expect(screen.getByRole("status").textContent).toBe("Disconnected");
  fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
  expect(screen.getByRole("status").textContent).toBe("Connecting…");
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-attempt")).toBe("1");
  expect(reconnect).not.toHaveBeenCalled();
});

it("uses the runtime's typed image-unavailable result", () => {
  render(<CloudDesktopPane client={client} asleep={false} control onReconnect={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));
  act(() => fixture.fail?.({ code: "cloud_desktop_image_unavailable" }));
  expect(screen.getByRole("status").textContent).toBe("Not available in this workspace image.");
  expect(screen.queryByTestId("fixture-vnc")).toBeNull();
});

it("says the desktop is being set up while the workspace installs it, and retries until it opens", () => {
  vi.useFakeTimers();
  try {
    render(<CloudDesktopPane client={client} asleep={false} control onReconnect={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Connected" }));
    act(() => fixture.fail?.({ code: "cloud_desktop_setting_up" }));
    expect(screen.getByRole("status").textContent).toBe("Setting up the cloud desktop…");
    expect(screen.getByText(/installing Chrome and the desktop/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
    expect(screen.queryByTestId("fixture-vnc")).toBeNull();
    // Still installing at the next try: it says so again and keeps trying.
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(screen.getByTestId("fixture-vnc").getAttribute("data-attempt")).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Connected" }));
    act(() => fixture.fail?.({ code: "cloud_desktop_setting_up" }));
    expect(screen.getByRole("status").textContent).toBe("Setting up the cloud desktop…");
    act(() => { vi.advanceTimersByTime(10_000); });
    // Installed: the desktop opens.
    expect(screen.getByTestId("fixture-vnc").getAttribute("data-attempt")).toBe("2");
    fireEvent.click(screen.getByRole("button", { name: "Connected" }));
    expect(screen.queryByRole("status")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("stops retrying the set-up when the workspace stops", () => {
  vi.useFakeTimers();
  try {
    const { rerender } = render(<CloudDesktopPane client={client} asleep={false} control onReconnect={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Connected" }));
    act(() => fixture.fail?.({ code: "cloud_desktop_setting_up" }));
    rerender(<CloudDesktopPane client={client} asleep control onReconnect={vi.fn()} />);
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(screen.getByRole("status").textContent).toBe("Workspace stopped");
    expect(screen.queryByTestId("fixture-vnc")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("explains a Chrome startup failure and offers to reconnect", () => {
  render(<CloudDesktopPane client={client} asleep={false} control onReconnect={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));
  act(() => fixture.fail?.({ code: "cloud_desktop_chrome_start_failed" }));
  expect(screen.getByRole("status").textContent).toBe("Chrome could not start in this workspace image.");
  fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
  expect(screen.getByRole("status").textContent).toBe("Connecting…");
});

it("shows a stopped workspace without opening VNC or offering to wake it", () => {
  const reconnect = vi.fn();
  render(<CloudDesktopPane client={client} asleep control onReconnect={reconnect} />);
  expect(screen.getByRole("status").textContent).toBe("Workspace stopped");
  expect(screen.queryByTestId("fixture-vnc")).toBeNull();
  expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
  expect(reconnect).not.toHaveBeenCalled();
});


it("falls back to watch when the runtime refuses control", () => {
  render(<CloudDesktopPane client={client} asleep={false} control onReconnect={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));
  act(() => fixture.fail?.({ code: "forbidden" }));
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("false");
  expect(screen.getByRole("status").textContent).toBe("Connecting…");
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));
  expect(fixture.opens).toEqual([true, false]);
  act(() => fixture.fail?.({ code: "forbidden" }));
  expect(screen.getByRole("status").textContent).toBe("Cloud desktop access is unavailable.");
});

// PRO-209: an agent driving the desktop's browser.
const driving = { agent: "Claude Code", tabTitle: "Push org events", action: "Clicking “Sign in”", actions: 6, held: false };

it("shows who drives and what it does, sends none of your input meanwhile, and takes control", async () => {
  const call = vi.fn().mockResolvedValue({});
  const controlled = { ...client, call } as unknown as CloudSessionModel["client"];
  const view = render(<CloudDesktopPane client={controlled} asleep={false} control agent={driving} onReconnect={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));
  expect(screen.getByTestId("cloud-desktop-agent").textContent).toContain("Claude Code is driving · tab Push org events");
  expect(screen.getByText(/Your clicks and keys are not sent while Claude Code drives\./)).toBeTruthy();
  expect(screen.getByTestId("cloud-desktop-agent-action").textContent).toBe("Clicking “Sign in” · action 6");
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("false");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Take control" })); });
  expect(call).toHaveBeenCalledWith("desktop.takeControl", {});

  view.rerender(<CloudDesktopPane client={controlled} asleep={false} control agent={{ ...driving, held: true }} onReconnect={vi.fn()} />);
  expect(screen.getByTestId("cloud-desktop-agent").textContent).toContain("You have control · Claude Code waits");
  expect(screen.queryByTestId("cloud-desktop-agent-action")).toBeNull();
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("true");
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Hand back" })); });
  expect(call).toHaveBeenLastCalledWith("desktop.handBack", {});
});

it("offers a watcher no control over the agent", () => {
  render(<CloudDesktopPane client={client} asleep={false} control={false} agent={driving} onReconnect={vi.fn()} />);
  expect(screen.getByTestId("cloud-desktop-agent").textContent).toContain("Claude Code is driving");
  expect(screen.queryByRole("button", { name: "Take control" })).toBeNull();
});

it("renders the live desktop control bar, toggles interactive input without reopening VNC, and supports expand toggle", () => {
  const onToggleExpand = vi.fn();
  const { rerender } = render(
    <CloudDesktopPane
      client={client}
      asleep={false}
      control
      workspaceName="dev-box"
      expanded={false}
      onToggleExpand={onToggleExpand}
      onReconnect={vi.fn()}
    />,
  );

  const bar = screen.getByTestId("cloud-desktop-control-bar");
  expect(bar.textContent).toContain("Connecting · dev-box");
  expect(screen.getByTestId("cloud-desktop-status-dot").className).toContain("bg-info");
  expect(screen.queryByTestId("cloud-desktop-interactive-ring")).toBeNull();

  // Connect the VNC stream -> live dot turns green, unfocused hint shows until canvas is focused.
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));
  expect(bar.textContent).toContain("Live · dev-box");
  expect(bar.textContent).toContain("Click to focus");
  expect(screen.getByTestId("cloud-desktop-status-dot").className).toContain("bg-add");
  expect(screen.queryByTestId("cloud-desktop-interactive-ring")).toBeNull();
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("true");
  expect(fixture.opens).toEqual([true]);

  // Focusing the canvas activates the interactive ring and updates the focus hint.
  fireEvent.click(screen.getByRole("button", { name: "Focus canvas" }));
  expect(screen.getByTestId("cloud-desktop-interactive-ring")).toBeTruthy();
  expect(bar.textContent).toContain("Focused · Keys go to desktop");

  // Fit/1:1, Quality, and Ctrl+Alt+Del toolbar controls work cleanly.
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-fit")).toBe("fit");
  fireEvent.click(screen.getByTestId("cloud-desktop-fit-toggle"));
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-fit")).toBe("1:1");
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-quality")).toBe("sharp");
  fireEvent.click(screen.getByTestId("cloud-desktop-quality-toggle"));
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-quality")).toBe("balanced");
  fireEvent.click(screen.getByTestId("cloud-desktop-cad"));
  expect(fixture.sendCtrlAltDel).toHaveBeenCalledTimes(1);

  // Pause input switches VncView to watch-only without reopening the desktop channel.
  fireEvent.click(screen.getByTestId("cloud-desktop-input-toggle"));
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("false");
  expect(screen.queryByTestId("cloud-desktop-interactive-ring")).toBeNull();
  expect(bar.textContent).toContain("Watch-only");
  expect(screen.getByTestId("cloud-desktop-input-toggle").textContent).toContain("Interact");
  expect(fixture.opens).toEqual([true]);

  // Resume interactive input and focus canvas again.
  fireEvent.click(screen.getByTestId("cloud-desktop-input-toggle"));
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Focus canvas" }));
  expect(screen.getByTestId("cloud-desktop-interactive-ring")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Blur canvas" }));
  expect(screen.queryByTestId("cloud-desktop-interactive-ring")).toBeNull();

  // Expand / Side-by-side button invokes onToggleExpand.
  const expandBtn = screen.getByTestId("cloud-desktop-expand-toggle");
  expect(expandBtn.textContent).toContain("Expand");
  fireEvent.click(expandBtn);
  expect(onToggleExpand).toHaveBeenCalledTimes(1);

  rerender(
    <CloudDesktopPane
      client={client}
      asleep={false}
      control
      workspaceName="dev-box"
      expanded
      onToggleExpand={onToggleExpand}
      onReconnect={vi.fn()}
    />,
  );
  expect(screen.getByTestId("cloud-desktop-expand-toggle").textContent).toContain("Side-by-side");
});

it("handles cloud_desktop_start_failed, retries once on transient backpressure, and resets watchFallback on reconnect", () => {
  vi.useFakeTimers();
  try {
    render(<CloudDesktopPane client={client} asleep={false} control onReconnect={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Connected" }));

    // Transient backpressure retries once cleanly while staying in Connecting.
    act(() => fixture.fail?.({ code: "backpressure" }));
    expect(screen.getByRole("status").textContent).toBe("Connecting…");
    act(() => { vi.advanceTimersByTime(300); });
    expect(screen.getByTestId("fixture-vnc").getAttribute("data-attempt")).toBe("1");

    // Re-connect resets the retry guard, then explicit start failure shows guidance + Reconnect.
    fireEvent.click(screen.getByRole("button", { name: "Connected" }));
    act(() => fixture.fail?.({ code: "cloud_desktop_start_failed" }));
    expect(screen.getByRole("status").textContent).toBe("Could not start the cloud desktop.");
    fireEvent.click(screen.getByRole("button", { name: "Reconnect" }));
    expect(screen.getByRole("status").textContent).toBe("Connecting…");

    // Watch fallback resets when user explicitly clicks Reconnect.
    fireEvent.click(screen.getByRole("button", { name: "Connected" }));
    act(() => fixture.fail?.({ code: "forbidden" }));
    expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("false");
    fireEvent.click(screen.getByTestId("cloud-desktop-reconnect-button"));
    expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("true");
  } finally {
    vi.useRealTimers();
  }
});

it("auto-reconnects on client link swap or offline-to-online recovery", () => {
  let listener: ((state: Record<string, unknown>) => void) | null = null;
  const statefulClient = {
    connection: { state: "connected", link: 1, runtimeGeneration: 1, runtimeEpoch: "a" } as Record<string, unknown>,
    hasCapability: () => true,
    onState: (fn: (state: Record<string, unknown>) => void) => {
      listener = fn;
      return () => { listener = null; };
    },
  };
  render(<CloudDesktopPane client={statefulClient as unknown as CloudSessionModel["client"]} asleep={false} control onReconnect={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-attempt")).toBe("0");

  // Link swap auto-reconnects.
  act(() => {
    statefulClient.connection = { state: "connected", link: 2, runtimeGeneration: 1, runtimeEpoch: "a" };
    listener?.(statefulClient.connection);
  });
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-attempt")).toBe("1");

  // Offline -> online recovery auto-reconnects.
  act(() => {
    statefulClient.connection = { state: "reconnecting" };
    listener?.(statefulClient.connection);
  });
  expect(screen.getByRole("status").textContent).toBe("Disconnected");
  act(() => {
    statefulClient.connection = { state: "connected", link: 3, runtimeGeneration: 2, runtimeEpoch: "b" };
    listener?.(statefulClient.connection);
  });
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-attempt")).toBe("2");
});

it("applies returned snapshot from desktop.takeControl immediately and surfaces hand errors", async () => {
  const call = vi.fn()
    .mockResolvedValueOnce({ browser: "on", driving: { ...driving, held: true } })
    .mockRejectedValueOnce(new Error("permission revoked"));
  const controlled = { ...client, call } as unknown as CloudSessionModel["client"];
  render(<CloudDesktopPane client={controlled} asleep={false} control agent={driving} onReconnect={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Take control" })); });
  expect(screen.getByTestId("cloud-desktop-agent").textContent).toContain("You have control · Claude Code waits");
  expect(screen.getByRole("button", { name: "Hand back" })).toBeTruthy();

  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Hand back" })); });
  expect(screen.getByRole("alert").textContent).toContain("permission revoked");
});

it("auto-reconnects with exponential backoff on transient stream drops, but does not loop when superseded", () => {
  vi.useFakeTimers();
  try {
    render(<CloudDesktopPane client={client} asleep={false} control onReconnect={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Connected" }));
    expect(screen.getByTestId("fixture-vnc").getAttribute("data-attempt")).toBe("0");

    // Transient drop schedules automatic retry after 1s.
    fireEvent.click(screen.getByRole("button", { name: "Drop widget" }));
    expect(screen.getByRole("status").textContent).toBe("Disconnected");
    expect(screen.getByText(/Reconnecting automatically \(attempt 1 of 6\)/)).toBeTruthy();

    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByTestId("fixture-vnc").getAttribute("data-attempt")).toBe("1");

    // Second drop backs off to 2s.
    fireEvent.click(screen.getByRole("button", { name: "Drop widget" }));
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByTestId("fixture-vnc").getAttribute("data-attempt")).toBe("1");
    act(() => { vi.advanceTimersByTime(1_000); });
    expect(screen.getByTestId("fixture-vnc").getAttribute("data-attempt")).toBe("2");

    // Superseded stream closes without entering an auto-reconnect loop.
    fireEvent.click(screen.getByRole("button", { name: "Connected" }));
    act(() => fixture.onCloseReason?.("superseded"));
    fireEvent.click(screen.getByRole("button", { name: "Drop widget" }));
    act(() => { vi.advanceTimersByTime(20_000); });
    expect(screen.getByTestId("fixture-vnc").getAttribute("data-attempt")).toBe("2");
  } finally {
    vi.useRealTimers();
  }
});

it("adapts Auto quality from live RTT metrics, renders telemetry popover, warns on missing first frame, and offers clipboard fallback", async () => {
  render(<CloudDesktopPane client={client} asleep={false} control onReconnect={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));

  // Starts sharp under low latency, adapts to balanced at 120ms and low at 260ms.
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-quality")).toBe("sharp");
  act(() => {
    fixture.onDesktopSize?.({ width: 1440, height: 900 });
    fixture.onMetrics?.({
      rttMs: 120, frameRate: 28, kbpsIn: 512, kbpsOut: 8,
      inFlightBytes: 1024, queuedBytes: 0, totalBytesIn: 100_000, totalBytesOut: 2048,
      receivedFrame: true, sinceLastFrameMs: 30,
    });
  });
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-quality")).toBe("balanced");

  act(() => {
    fixture.onMetrics?.({
      rttMs: 260, frameRate: 12, kbpsIn: 140, kbpsOut: 4,
      inFlightBytes: 2048, queuedBytes: 0, totalBytesIn: 150_000, totalBytesOut: 4096,
      receivedFrame: false, sinceLastFrameMs: 11_000,
    });
  });
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-quality")).toBe("low");
  expect(screen.getByTestId("cloud-desktop-no-frame").textContent).toContain("Waiting for desktop frame");

  // Open telemetry popover and verify metrics + honest RFB audio label.
  fireEvent.click(screen.getByTestId("cloud-desktop-stats-toggle"));
  const popover = screen.getByTestId("cloud-desktop-stats-popover");
  expect(popover.textContent).toContain("260 ms");
  expect(popover.textContent).toContain("12 fps");
  expect(popover.textContent).toContain("1440×900");
  expect(popover.textContent).toContain("Video only (RFB)");

  // Clipboard fallback button copies VM clipboard text with a fresh user gesture.
  act(() => fixture.onClipboardFallback?.("vm-copied-token"));
  const copyBtn = screen.getByTestId("cloud-desktop-copy-fallback");
  await act(async () => { fireEvent.click(copyBtn); });
  expect(fixture.copyText).toHaveBeenCalledWith("vm-copied-token");
  expect(screen.queryByTestId("cloud-desktop-copy-fallback")).toBeNull();
});

it("uploads valid dropped files to the workspace and rejects path traversal names", async () => {
  render(<CloudDesktopPane client={client} asleep={false} control onReconnect={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));

  const root = screen.getByTestId("cloud-desktop");
  const validFile = { name: "demo.txt", size: 5, arrayBuffer: async () => new TextEncoder().encode("hello").buffer };
  const badFile = { name: "../escape.txt", size: 4, arrayBuffer: async () => new TextEncoder().encode("nope").buffer };

  await act(async () => {
    fireEvent.drop(root, { dataTransfer: { files: [badFile, validFile], types: ["Files"] } });
  });

  expect(fixture.writeRemoteFile).toHaveBeenCalledTimes(1);
  expect(fixture.writeRemoteFile).toHaveBeenCalledWith(client, "demo.txt", expect.any(Uint8Array), undefined);
  expect(screen.getByTestId("cloud-desktop-upload-notice").textContent).toContain("Uploaded demo.txt to workspace");
});

it("offers an inline Start workspace button when stopped, marks desktop controls toast-avoid, and keeps the last frame scrim during reconnect", () => {
  const start = vi.fn();
  const { rerender } = render(
    <CloudDesktopPane client={client} asleep control onReconnect={vi.fn()} onStartWorkspace={start} />,
  );
  expect(screen.getByRole("status").textContent).toBe("Workspace stopped");
  fireEvent.click(screen.getByRole("button", { name: "Start workspace" }));
  expect(start).toHaveBeenCalledOnce();

  // Wake and receive a live frame: controls and telemetry popover are marked data-toast-avoid.
  rerender(<CloudDesktopPane client={client} asleep={false} control onReconnect={vi.fn()} onStartWorkspace={start} />);
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));
  expect(screen.getByTestId("cloud-desktop-control-bar").hasAttribute("data-toast-avoid")).toBe(true);
  fireEvent.click(screen.getByTestId("cloud-desktop-stats-toggle"));
  expect(screen.getByTestId("cloud-desktop-stats-popover").hasAttribute("data-toast-avoid")).toBe(true);

  act(() => {
    fixture.onMetrics?.({
      rttMs: 40,
      frameRate: 30,
      kbpsIn: 120,
      kbpsOut: 5,
      queuedBytes: 0,
      inFlightBytes: 0,
      totalBytesIn: 4096,
      totalBytesOut: 128,
      receivedFrame: true,
      sinceLastFrameMs: 10,
    });
  });

  // Brief disconnect after a frame keeps the translucent reconnecting scrim instead of blanking the screen.
  fireEvent.click(screen.getByRole("button", { name: "Drop widget" }));
  expect(screen.getByTestId("cloud-desktop-reconnecting-scrim")).toBeTruthy();

  expect(formatGapMs(450)).toBe("450 ms");
  expect(formatGapMs(2500)).toBe("2.5 s");
  expect(formatGapMs(65_000)).toBe("1m 5s");
});

it("pauses interactive input on Shift+Escape and resets stale failure when client changes", () => {
  const clientA = {
    connection: { state: "connected" },
    hasCapability: () => true,
  } as unknown as CloudSessionModel["client"];
  const clientB = {
    connection: { state: "connected" },
    hasCapability: () => true,
  } as unknown as CloudSessionModel["client"];

  const { rerender } = render(
    <CloudDesktopPane client={clientA} asleep={false} control onReconnect={vi.fn()} />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("true");

  // Shift+Escape pauses input
  fireEvent.keyDown(screen.getByTestId("cloud-desktop"), { key: "Escape", shiftKey: true });
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("false");
  expect(screen.getByTestId("cloud-desktop-input-toggle").getAttribute("aria-pressed")).toBe("false");

  // Trigger a failure on clientA, then switch to clientB -> failure resets cleanly
  act(() => fixture.fail?.({ code: "cloud_desktop_chrome_start_failed" }));
  expect(screen.getByRole("status").textContent).toBe("Chrome could not start in this workspace image.");

  rerender(<CloudDesktopPane client={clientB} asleep={false} control onReconnect={vi.fn()} />);
  expect(screen.getByTestId("fixture-vnc")).toBeTruthy();
  expect(screen.getByTestId("cloud-desktop-reconnect-button")).toBeTruthy();
});

it("toggles Auto-resize and sends a VNC screenshot to chat", async () => {
  render(
    <CloudDesktopPane
      client={client}
      asleep={false}
      control
      expanded={false}
      workspaceName="dev-vm"
      sessionId="sess-cloud"
      onReconnect={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));

  const vnc = screen.getByTestId("fixture-vnc");
  expect(vnc.getAttribute("data-resize")).toBe("true");

  const resizeToggle = screen.getByTestId("cloud-desktop-autoresize-toggle");
  expect(resizeToggle.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(resizeToggle);
  expect(resizeToggle.getAttribute("aria-pressed")).toBe("false");
  expect(vnc.getAttribute("data-resize")).toBe("false");
  fireEvent.click(resizeToggle);
  expect(resizeToggle.getAttribute("aria-pressed")).toBe("true");
  expect(vnc.getAttribute("data-resize")).toBe("true");

  const shotBtn = screen.getByTestId("cloud-desktop-send-screenshot");
  fireEvent.click(shotBtn);
  await act(async () => {
    await Promise.resolve();
  });
  expect(fixture.captureScreenshot).toHaveBeenCalledTimes(1);
  expect(fixture.sendBrowserScreenshotToComposer).toHaveBeenCalledWith(
    expect.objectContaining({
      sessionId: "sess-cloud",
      imageSrc: "data:image/png;base64,iVBORw0KGgo=",
    }),
  );
});

it("captures Shift+Escape even when an inner VNC element stops bubbling, and dismisses the compact Display popover on outside click, Escape, or leaving compact mode", () => {
  const client = {
    connection: { state: "connected" },
    hasCapability: () => true,
  } as unknown as CloudSessionModel["client"];
  const { rerender } = render(
    <div>
      <button type="button" data-testid="outside-target">Outside</button>
      <CloudDesktopPane client={client} asleep={false} control compact onReconnect={vi.fn()} />
    </div>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("true");

  // Simulate noVNC's canvas swallowing Escape during bubble phase: capture phase on CloudDesktopPane still pauses input.
  const vncEl = screen.getByTestId("fixture-vnc");
  const stopBubble = (event: KeyboardEvent) => event.stopPropagation();
  vncEl.addEventListener("keydown", stopBubble);
  fireEvent.keyDown(vncEl, { key: "Escape", shiftKey: true });
  vncEl.removeEventListener("keydown", stopBubble);
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("false");

  // Open compact Display popover -> Escape dismisses it.
  fireEvent.click(screen.getByTestId("cloud-desktop-display-toggle"));
  expect(screen.getByTestId("cloud-desktop-display-popover")).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.queryByTestId("cloud-desktop-display-popover")).toBeNull();

  // Reopen -> clicking outside dismisses it.
  fireEvent.click(screen.getByTestId("cloud-desktop-display-toggle"));
  expect(screen.getByTestId("cloud-desktop-display-popover")).toBeTruthy();
  fireEvent.pointerDown(screen.getByTestId("outside-target"));
  expect(screen.queryByTestId("cloud-desktop-display-popover")).toBeNull();

  // Reopen -> switching compact off then back on keeps it closed.
  fireEvent.click(screen.getByTestId("cloud-desktop-display-toggle"));
  expect(screen.getByTestId("cloud-desktop-display-popover")).toBeTruthy();
  rerender(
    <div>
      <button type="button" data-testid="outside-target">Outside</button>
      <CloudDesktopPane client={client} asleep={false} control compact={false} onReconnect={vi.fn()} />
    </div>,
  );
  rerender(
    <div>
      <button type="button" data-testid="outside-target">Outside</button>
      <CloudDesktopPane client={client} asleep={false} control compact onReconnect={vi.fn()} />
    </div>,
  );
  expect(screen.queryByTestId("cloud-desktop-display-popover")).toBeNull();
});

it("sends a screenshot to the chat it is shown beside, and says so when there is none", async () => {
  const client = { connection: { state: "connected" }, hasCapability: () => true } as unknown as CloudSessionModel["client"];
  render(<CloudDesktopPane client={client} asleep={false} control sessionId="cloud:o:w:s" tabId="tab-cloud" onReconnect={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));

  fixture.sendBrowserScreenshotToComposer.mockClear();
  await act(async () => void fireEvent.click(screen.getByTestId("cloud-desktop-send-screenshot")));
  expect(fixture.sendBrowserScreenshotToComposer).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "cloud:o:w:s", tabId: "tab-cloud", attachOnly: true }));
  expect(screen.queryByTestId("cloud-desktop-upload-notice")).toBeNull();

  fixture.sendBrowserScreenshotToComposer.mockResolvedValueOnce({ tabId: null as unknown as string, prompt: "shot", storedPath: null });
  await act(async () => void fireEvent.click(screen.getByTestId("cloud-desktop-send-screenshot")));
  expect(screen.getByTestId("cloud-desktop-upload-notice").textContent).toContain("Open a chat first");
});

it("puts the stats away on Escape or a press outside them, and keeps them for a press inside", () => {
  const client = { connection: { state: "connected" }, hasCapability: () => true } as unknown as CloudSessionModel["client"];
  render(<CloudDesktopPane client={client} asleep={false} control onReconnect={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));
  const toggle = screen.getByTestId("cloud-desktop-stats-toggle");

  fireEvent.click(toggle);
  fireEvent.pointerDown(screen.getByTestId("cloud-desktop-stats-popover"));
  expect(screen.queryByTestId("cloud-desktop-stats-popover")).not.toBeNull();
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(screen.queryByTestId("cloud-desktop-stats-popover")).toBeNull();

  fireEvent.click(toggle);
  fireEvent.pointerDown(document.body);
  expect(screen.queryByTestId("cloud-desktop-stats-popover")).toBeNull();

  // One press on the toggle closes them; it does not close and open them again.
  fireEvent.click(toggle);
  fireEvent.pointerDown(toggle);
  fireEvent.click(toggle);
  expect(screen.queryByTestId("cloud-desktop-stats-popover")).toBeNull();
});

it("says a workspace on its way back is starting, with another try only when it is given one, and why a start failed", () => {
  const retry = vi.fn();
  const { rerender } = render(<CloudDesktopPane client={client} asleep comingUp control onReconnect={vi.fn()} />);
  expect(screen.getByRole("status").textContent).toBe("Starting workspace…");
  expect(screen.queryByRole("button", { name: /Start workspace|Try again/ })).toBeNull();
  rerender(<CloudDesktopPane client={client} asleep comingUp control onReconnect={vi.fn()} onStartWorkspace={retry} />);
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(retry).toHaveBeenCalledOnce();
  rerender(<CloudDesktopPane client={client} asleep control onReconnect={vi.fn()} onStartWorkspace={retry} startNote="The provider did not answer." />);
  expect(screen.getByText("The provider did not answer.")).toBeTruthy();
});
