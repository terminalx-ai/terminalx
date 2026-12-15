import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { MutableRefObject } from "react";
import type { CloudSessionModel } from "@/lib/cloudSession";
import type { VncActions, VncFitMode, VncQuality, VncState } from "@/components/computer/VncView";
import { CloudDesktopPane } from "./CloudDesktopPane";

const fixture = vi.hoisted(() => ({
  fail: null as ((error: unknown) => void) | null,
  opens: [] as boolean[],
  pasteText: vi.fn(),
  sendCtrlAltDel: vi.fn(),
  focus: vi.fn(),
}));

vi.mock("@/lib/cloudDesktopChannel", () => ({
  CloudDesktopChannel: class {
    constructor(_client: unknown, control: boolean, fail: (error: unknown) => void) {
      fixture.opens.push(control);
      fixture.fail = fail;
    }
  },
}));

vi.mock("@/components/computer/VncView", () => ({
  VncView: ({ attempt, control, fitMode, quality, onState, onFocusChange, actionsRef, openChannel }: {
    attempt: number;
    control: boolean;
    fitMode?: VncFitMode;
    quality?: VncQuality;
    onState: (state: VncState) => void;
    onFocusChange?: (focused: boolean) => void;
    actionsRef?: MutableRefObject<VncActions | null>;
    openChannel: () => unknown;
  }) => {
    if (actionsRef) {
      actionsRef.current = {
        pasteText: fixture.pasteText,
        sendCtrlAltDel: fixture.sendCtrlAltDel,
        focus: fixture.focus,
      };
    }
    return <div
      data-testid="fixture-vnc"
      data-attempt={attempt}
      data-control={control}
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
  fixture.opens.length = 0;
  fixture.pasteText.mockReset();
  fixture.sendCtrlAltDel.mockReset();
  fixture.focus.mockReset();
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
    fireEvent.click(screen.getByTestId("cloud-desktop-reconnect-toolbar"));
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
