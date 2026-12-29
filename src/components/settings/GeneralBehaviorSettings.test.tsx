import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry, TabEntry } from "@/types/session";

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(async () => () => {}),
  sendNotification: vi.fn(),
  check: vi.fn(),
  install: vi.fn(),
  relaunch: vi.fn(),
  runtimeWork: vi.fn(),
  planUpdate: vi.fn(),
  handOverInstalled: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({ listen: mocks.listen }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => ({ setBadgeCount: vi.fn(async () => undefined) }) }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(async () => true),
  requestPermission: vi.fn(async () => "granted"),
  sendNotification: mocks.sendNotification,
}));
vi.mock("@/lib/nativeUpdater", () => ({ check: mocks.check }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: mocks.relaunch }));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  localRuntime: {
    work: mocks.runtimeWork,
    planUpdate: mocks.planUpdate,
    handOverInstalled: mocks.handOverInstalled,
  },
}));

class FakeOscillator {
  type = "sine";
  frequency = { value: 0 };
  onended: (() => void) | null = null;
  connect = vi.fn((node) => node);
  disconnect = vi.fn();
  start = vi.fn();
  stop = vi.fn();
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  state = "running";
  currentTime = 0;
  destination = {};
  oscillators: FakeOscillator[] = [];
  resume = vi.fn(async () => {});
  close = vi.fn(async () => {});
  constructor() {
    FakeAudioContext.instances.push(this);
  }
  createOscillator() {
    const osc = new FakeOscillator();
    this.oscillators.push(osc);
    return osc;
  }
  createGain() {
    return {
      gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
  }
}

beforeEach(() => {
  localStorage.clear();
  FakeAudioContext.instances = [];
  vi.stubGlobal("AudioContext", FakeAudioContext);
  mocks.invoke.mockReset();
  mocks.invoke.mockImplementation(async (cmd: string, args?: { enabled?: boolean }) => {
    if (cmd === "get_notifications_enabled") return true;
    if (cmd === "set_notifications_enabled") return args?.enabled ?? true;
    if (cmd === "notification_permission") return "granted";
    return undefined;
  });
  mocks.sendNotification.mockReset();
  mocks.check.mockReset();
  mocks.install.mockReset().mockResolvedValue(undefined);
  mocks.relaunch.mockReset().mockResolvedValue(undefined);
  mocks.runtimeWork.mockReset().mockResolvedValue({ epoch: "e1", work: [], readAt: 1000 });
  mocks.planUpdate.mockReset().mockResolvedValue({});
  mocks.handOverInstalled.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("PRO-147 General behavior settings", () => {
  it("switches Send key between Enter and Mod+Enter, rewriting composer bindings as a pair", async () => {
    vi.resetModules();
    const { SendKeyRow } = await import("./GeneralBehaviorSettings");
    const { bindingsOf, matchesShortcut } = await import("@/lib/shortcuts");
    const { getPrefs } = await import("@/lib/prefs");

    render(<SendKeyRow />);

    expect(bindingsOf("composer.send")).toEqual(["enter"]);
    expect(bindingsOf("composer.newLine")).toEqual(["shift+enter"]);

    const radios = within(screen.getByRole("radiogroup", { name: "Send key" })).getAllByRole("radio");
    expect(radios).toHaveLength(2);
    fireEvent.click(radios[1]);

    expect(getPrefs().sendKey).toBe("mod+enter");
    expect(bindingsOf("composer.send")).toEqual(["mod+enter"]);
    expect(bindingsOf("composer.newLine")).toEqual(["enter"]);
    expect(bindingsOf("composer.sendAlternate")).toEqual(["mod+shift+enter"]);

    // Verify keydown matching: plain Enter is newLine, Mod+Enter is send.
    const plainEnter = new KeyboardEvent("keydown", { key: "Enter" });
    const ctrlEnter = new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true });
    expect(matchesShortcut(plainEnter, "composer.send")).toBe(false);
    expect(matchesShortcut(plainEnter, "composer.newLine")).toBe(true);
    expect(matchesShortcut(ctrlEnter, "composer.send")).toBe(true);

    // Switching back to Enter restores the default pair cleanly.
    fireEvent.click(radios[0]);
    expect(getPrefs().sendKey).toBe("enter");
    expect(bindingsOf("composer.send")).toEqual(["enter"]);
    expect(bindingsOf("composer.newLine")).toEqual(["shift+enter"]);
    expect(bindingsOf("composer.sendAlternate")).toEqual(["mod+enter"]);
  });

  it("switches Follow-ups while the agent works between Queue and Steer", async () => {
    vi.resetModules();
    const { FollowUpsRow } = await import("./GeneralBehaviorSettings");
    const { getPrefs } = await import("@/lib/prefs");

    render(<FollowUpsRow />);
    const group = screen.getByRole("radiogroup", { name: "Messages while the agent works" });
    const queue = within(group).getByRole("radio", { name: "Queue" });
    const steer = within(group).getByRole("radio", { name: "Steer" });
    expect(steer.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(queue);
    expect(getPrefs().followUps).toBe("hold");
    expect(queue.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(steer);
    expect(getPrefs().followUps).toBe("now");
    expect(steer.getAttribute("aria-checked")).toBe("true");
  });

  it("binds Desktop notifications to the Rust flag and stops banners immediately when turned off", async () => {
    vi.resetModules();
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const { setAppWindowForTest } = await import("@/lib/appWindow");
    setAppWindowForTest("main");
    const { NotificationsSettingsTab } = await import("./NotificationsSettingsTab");
    const notify = await import("@/lib/notify");

    render(<NotificationsSettingsTab />);
    const toggle = screen.getByRole("switch", { name: /^Notifications on this / });
    await waitFor(() => expect(mocks.invoke).toHaveBeenCalledWith("get_notifications_enabled"));
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    const tab: TabEntry = { id: "t1", harness: "claude", model: "", permissionMode: "default", status: "in_progress", created: "x", modified: "x" };
    const session: SessionEntry = {
      id: "s1", kind: "quick", projectPath: "/p", cwd: "/p", worktreeRemoved: false,
      title: "Fix bug", created: "x", modified: "x", archived: false, pinned: false, tabs: [tab], activeTab: "t1",
    };

    // With notifications on, unfocused main window sends a desktop banner when an agent needs attention.
    notify.noteStatusChange(session, tab, "in_progress", "waiting");
    await waitFor(() => expect(mocks.sendNotification).toHaveBeenCalledTimes(1));

    // Turn off without restart: persists to Rust and immediately suppresses desktop banners.
    await act(async () => {
      fireEvent.click(toggle);
    });
    expect(mocks.invoke).toHaveBeenCalledWith("set_notifications_enabled", { enabled: false });
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    notify.noteStatusChange(session, tab, "in_progress", "waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.sendNotification).toHaveBeenCalledTimes(1);
  });

  it("plays the selected completion sound on Test and at turn end, and stays silent for No sound", async () => {
    vi.resetModules();
    const { CompletionSoundControl } = await import("./GeneralBehaviorSettings");
    const { playSound } = await import("@/lib/notify");
    const { getPrefs } = await import("@/lib/prefs");

    const off = render(<CompletionSoundControl disabled />);
    expect((screen.getByRole("combobox", { name: "Which sound" }) as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /Test/ }) as HTMLButtonElement).disabled).toBe(true);
    off.unmount();
    render(<CompletionSoundControl />);
    const select = screen.getByLabelText("Which sound") as HTMLSelectElement;
    const testButton = screen.getByRole("button", { name: /Test/i });

    // Select Raccoon chirp (3 notes) and press Test.
    fireEvent.change(select, { target: { value: "raccoon-chirp" } });
    expect(getPrefs().completionSound).toBe("raccoon-chirp");
    expect(getPrefs().sounds).toBe(true);

    fireEvent.click(testButton);
    const testFreqs = FakeAudioContext.instances[0].oscillators.map((o) => o.frequency.value);
    expect(testFreqs).toEqual([1180, 1560, 1920]);
    FakeAudioContext.instances[0].oscillators.forEach((o) => o.onended?.());

    // Turn end plays the exact same sound.
    playSound("done");
    const turnEndFreqs = FakeAudioContext.instances[1].oscillators.map((o) => o.frequency.value);
    expect(turnEndFreqs).toEqual(testFreqs);

    // Selecting "No sound" disables Test and silences turn-end tones.
    fireEvent.change(select, { target: { value: "none" } });
    expect(getPrefs().sounds).toBe(false);
    expect((testButton as HTMLButtonElement).disabled).toBe(true);
    const countBefore = FakeAudioContext.instances.length;
    playSound("done");
    expect(FakeAudioContext.instances.length).toBe(countBefore);
  });

  it("strips the stock “You’re absolutely right!” opener only when Hide switch is enabled", async () => {
    vi.resetModules();
    const { HideSycophanticOpenerRow } = await import("./GeneralBehaviorSettings");
    const { stripSycophanticOpener } = await import("@/lib/replyFilter");
    const { getPrefs } = await import("@/lib/prefs");

    render(<HideSycophanticOpenerRow />);
    const toggle = screen.getByRole("switch", { name: /Hide “You’re absolutely right”/i });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(getPrefs().hideSycophanticOpener).toBe(true);

    expect(stripSycophanticOpener("You're absolutely right! Let's fix the test.")).toBe("Let's fix the test.");
    expect(stripSycophanticOpener("You’re absolutely right — here is the diff.")).toBe("here is the diff.");
    expect(stripSycophanticOpener("You're absolutely right!")).toBe("You're absolutely right!");
    expect(stripSycophanticOpener("Here is the fix.")).toBe("Here is the fix.");
  });

  it("fires idle restart only when no tab is working or holding a queued message", async () => {
    vi.resetModules();
    const { RestartWhenIdleRow } = await import("./GeneralBehaviorSettings");
    const sessions = await import("@/lib/sessions");
    const idleUpdate = await import("@/lib/idleUpdate");
    const updates = await import("@/lib/updates");

    mocks.check.mockResolvedValue({ version: "2.0.0", downloadAndInstall: mocks.install });

    const workingTab: TabEntry = { id: "t1", harness: "claude", model: "", permissionMode: "default", status: "in_progress", created: "x", modified: "x" };
    const session: SessionEntry = {
      id: "s1", kind: "quick", projectPath: "/p", cwd: "/p", worktreeRemoved: false,
      title: "Build", created: "x", modified: "x", archived: false, pinned: false, tabs: [workingTab], activeTab: "t1",
    };
    sessions.upsertSession(session);

    render(<RestartWhenIdleRow />);
    const toggle = screen.getByRole("switch", { name: "Update when nothing is running" });
    fireEvent.click(toggle);

    await act(async () => {
      await updates.checkForUpdate({ quiet: true });
    });

    // Tab is still working -> must NOT install.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.install).not.toHaveBeenCalled();

    // Tab finishes, but holds a queued message -> still must NOT install.
    idleUpdate.noteTabHeldCount("t1", 1);
    sessions.upsertSession({ ...session, tabs: [{ ...workingTab, status: "completed" }] });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mocks.install).not.toHaveBeenCalled();

    // Queued message clears -> now truly idle, so install & relaunch fires!
    await act(async () => {
      idleUpdate.noteTabHeldCount("t1", 0);
    });
    await waitFor(() => expect(mocks.relaunch).toHaveBeenCalledOnce());
    expect(mocks.install).toHaveBeenCalledOnce();
  });
});
