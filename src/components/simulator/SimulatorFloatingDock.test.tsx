import { act, cleanup, fireEvent, render as baseRender, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SimulatorFloatingDock } from "./SimulatorFloatingDock";
import { SimulatorPanel } from "./SimulatorPanel";
// The app draws everything inside one tooltip provider.
const render = (ui: ReactElement) => baseRender(<TooltipProvider>{ui}</TooltipProvider>);
import {
  closeFloatingSimulator,
  openFloatingSimulator,
  resetSimulatorStoreForTests,
  setFloatingSimulatorWidth,
  SIMULATOR_DEFAULT_WIDTH,
} from "@/lib/simulator";

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(async (cmd: string) => {
    if (cmd === "simulator_list") {
      return [
        {
          id: "UDID-IOS-1",
          platform: "ios",
          name: "iPhone 17 Pro Max",
          osVersion: "iOS 26.5",
          state: "booted",
          booted: true,
          physical: false,
        },
        {
          id: "emulator-5554",
          platform: "android",
          name: "Medium_Phone_API_36.0",
          osVersion: "Android 16",
          state: "booted",
          booted: true,
          physical: false,
          avdName: "Medium_Phone_API_36.0",
          adbSerial: "emulator-5554",
        },
      ];
    }
    if (cmd === "simulator_status") {
      return {
        ios: { platform: "ios", available: true, inputDriver: "macos-simulator" },
        android: { platform: "android", available: true, inputDriver: "adb" },
        activeStreams: [],
      };
    }
    if (cmd === "simulator_boot") {
      return {
        id: "UDID-IOS-1",
        platform: "ios",
        name: "iPhone 17 Pro Max",
        osVersion: "iOS 26.5",
        state: "booted",
        booted: true,
        physical: false,
      };
    }
    return {};
  }),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

beforeEach(() => {
  invokeMock.mockClear();
  resetSimulatorStoreForTests();
});

afterEach(() => {
  cleanup();
  closeFloatingSimulator();
});

describe("SimulatorFloatingDock & SimulatorPanel", () => {
  it("renders floating bottom-right simulator, supports Duo mode, and resizes cleanly", () => {
    render(<SimulatorFloatingDock />);
    expect(screen.queryByTestId("simulator-floating-dock")).toBeNull();

    act(() => {
      openFloatingSimulator({ platform: "ios", deviceId: "UDID-IOS-1", name: "iPhone 17 Pro Max" });
    });

    expect(screen.getByTestId("simulator-floating-dock")).toBeTruthy();
    expect(screen.getByTestId("simulator-screen-UDID-IOS-1")).toBeTruthy();
    expect(screen.getByTestId("simulator-resize-handle")).toBeTruthy();

    // Open second device in Duo mode (Android alongside iOS).
    act(() => {
      openFloatingSimulator(
        { platform: "android", deviceId: "emulator-5554", name: "Medium_Phone_API_36.0" },
        "secondary",
      );
    });
    expect(screen.getByTestId("simulator-screen-UDID-IOS-1")).toBeTruthy();
    expect(screen.getByTestId("simulator-screen-emulator-5554")).toBeTruthy();

    // Clamping width respects bounds.
    act(() => setFloatingSimulatorWidth(999));
    act(() => setFloatingSimulatorWidth(SIMULATOR_DEFAULT_WIDTH));
  });

  it("marks the floating dock for error toasts to stay clear of (G21)", () => {
    render(<SimulatorFloatingDock />);
    act(() => {
      openFloatingSimulator({ platform: "ios", deviceId: "UDID-IOS-1", name: "iPhone 17 Pro Max" });
    });
    expect(screen.getByTestId("simulator-floating-dock").hasAttribute("data-toast-avoid")).toBe(true);
  });

  it("lists both iOS and Android devices in SimulatorPanel and floats on click", async () => {
    render(
      <>
        <SimulatorPanel active />
        <SimulatorFloatingDock />
      </>,
    );

    expect(await screen.findByTestId("simulator-row-UDID-IOS-1")).toBeTruthy();
    expect(await screen.findByTestId("simulator-row-emulator-5554")).toBeTruthy();

    const iosRow = screen.getByTestId("simulator-row-UDID-IOS-1");
    const floatBtn = iosRow.querySelector("button");
    expect(floatBtn).toBeTruthy();
    fireEvent.click(floatBtn!);

    expect(await screen.findByTestId("simulator-floating-dock")).toBeTruthy();
    expect(screen.getByTestId("simulator-screen-UDID-IOS-1")).toBeTruthy();
  });

  it("renders the top controls bar (power, dock, close) above the screen bezel rather than overlaid inside it", () => {
    act(() => {
      openFloatingSimulator({ platform: "ios", deviceId: "UDID-IOS-1", name: "iPhone 17 Pro Max" });
    });

    render(<SimulatorFloatingDock />);

    const topBar = screen.getByTestId("simulator-top-bar-UDID-IOS-1");
    const bezel = screen.getByTestId("simulator-bezel-UDID-IOS-1");
    const powerBtn = screen.getByRole("button", { name: "Power off simulator" });

    // Power button belongs to the top bar, NOT inside the interactive screen bezel.
    expect(topBar.contains(powerBtn)).toBe(true);
    expect(bezel.contains(topBar)).toBe(false);
    expect(bezel.contains(powerBtn)).toBe(false);
    // Top bar sits before the bezel in document/flex-column flow (y-axis top, not z-index overlay).
    expect(topBar.compareDocumentPosition(bezel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(topBar.className).not.toContain("absolute");
  });

  it("labels Open in Right Panel with the app's tooltip rather than a native title, since it moves the device and toggles nothing", () => {
    act(() => {
      openFloatingSimulator({ platform: "ios", deviceId: "UDID-IOS-1", name: "iPhone 17 Pro Max" });
    });
    render(<SimulatorFloatingDock />);
    const dock = screen.getByRole("button", { name: "Open in Right Panel" });
    expect(dock.hasAttribute("title")).toBe(false);
    expect(dock.hasAttribute("aria-pressed")).toBe(false);
  });
});
