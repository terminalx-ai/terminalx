import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { CloudSessionModel } from "@/lib/cloudSession";
import type { VncState } from "@/components/computer/VncView";
import { CloudDesktopPane } from "./CloudDesktopPane";

const fixture = vi.hoisted(() => ({
  fail: null as ((error: unknown) => void) | null,
  opens: [] as boolean[],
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
  VncView: ({ attempt, control, onState, openChannel }: {
    attempt: number; control: boolean; onState: (state: VncState) => void; openChannel: () => unknown;
  }) => <div data-testid="fixture-vnc" data-attempt={attempt} data-control={control}>
    <button type="button" onClick={() => { openChannel(); onState("connected"); }}>Connected</button>
    <button type="button" onClick={() => onState("disconnected")}>Drop widget</button>
  </div>,
}));

afterEach(() => { cleanup(); fixture.fail = null; fixture.opens.length = 0; });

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

  // Connect the VNC stream -> live dot turns green, interactive focus ring appears, interactive is ON by default.
  fireEvent.click(screen.getByRole("button", { name: "Connected" }));
  expect(bar.textContent).toContain("Live · dev-box");
  expect(bar.textContent).toContain("Click or type to interact with Chrome & desktop apps");
  expect(screen.getByTestId("cloud-desktop-status-dot").className).toContain("bg-add");
  expect(screen.getByTestId("cloud-desktop-interactive-ring")).toBeTruthy();
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("true");
  expect(fixture.opens).toEqual([true]);

  // Pause input switches VncView to watch-only without reopening the desktop channel.
  fireEvent.click(screen.getByTestId("cloud-desktop-input-toggle"));
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("false");
  expect(screen.queryByTestId("cloud-desktop-interactive-ring")).toBeNull();
  expect(bar.textContent).toContain("Watch-only");
  expect(screen.getByTestId("cloud-desktop-input-toggle").textContent).toContain("Interact");
  expect(fixture.opens).toEqual([true]);

  // Resume interactive input.
  fireEvent.click(screen.getByTestId("cloud-desktop-input-toggle"));
  expect(screen.getByTestId("fixture-vnc").getAttribute("data-control")).toBe("true");
  expect(screen.getByTestId("cloud-desktop-interactive-ring")).toBeTruthy();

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
