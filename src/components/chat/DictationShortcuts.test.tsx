import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRef, useState } from "react";
import type { DictationState } from "@/lib/dictation";

const store = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const idle = { phase: "idle", text: "", session: 0, target: null, error: null, settings: null, available: true, engine: "Apple" };
  const store = {
    state: idle as unknown as DictationState,
    listeners,
    set(patch: Partial<DictationState>) {
      store.state = { ...store.state, ...patch };
      for (const listener of listeners) listener();
    },
    reset: () => store.set(idle as unknown as DictationState),
  };
  return store;
});

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@/lib/transcriptionInput", () => ({ useTranscriptionInput: () => ({ saving: false }) }));
vi.mock("./TranscriptionInputPicker", () => ({ TranscriptionInputPicker: () => null }));
vi.mock("@/lib/dictation", async (importOriginal) => {
  const { formatDictationElapsed } = await importOriginal<typeof import("@/lib/dictation")>();
  const { useSyncExternalStore } = await import("react");
  return {
    formatDictationElapsed,
    useDictation: () =>
      useSyncExternalStore(
        (cb) => {
          store.listeners.add(cb);
          return () => store.listeners.delete(cb);
        },
        () => store.state,
      ),
    dictationAvailable: () => Promise.resolve(true),
    clearDictationError: vi.fn(),
    startDictation: vi.fn((target: string) => {
      if (store.state.phase !== "idle") return null;
      store.set({ phase: "listening", session: store.state.session + 1, target, text: "" });
      return store.state.session;
    }),
    stopDictation: vi.fn(async () => {
      if (store.state.phase !== "idle") store.set({ phase: "idle", target: null });
    }),
    cancelDictation: vi.fn(async () => {
      if (store.state.phase !== "idle") store.set({ phase: "idle", target: null, text: "" });
    }),
  };
});

const { startDictation, stopDictation, cancelDictation } = await import("@/lib/dictation");
const { HOLD_DELAY_MS } = await import("@/lib/hotkeys");
const { setPrefs } = await import("@/lib/prefs");
const { TooltipProvider } = await import("@/components/ui/tooltip");
const { DictationStatus, MicButton, POINTER_PTT_HOLD_MS, useDictationInto, useDictationShortcuts } = await import("./Dictation");

// jsdom is not a Mac, so the macOS default (hold Right Option, or ⇧⌘D) is stored explicitly; `mod` is Ctrl here.
const MAC_DICTATION = { "composer.dictate": ["hold:AltRight", "mod+shift+d"] };
const rightOption = { key: "Alt", code: "AltRight", altKey: true };

function Composer({ enabled = true }: { enabled?: boolean }) {
  const [draft, setDraft] = useState("");
  const field = useRef<HTMLTextAreaElement>(null);
  const dictation = useDictationInto("tab-1", draft, setDraft, field);
  useDictationShortcuts(dictation, enabled);
  return (
    <TooltipProvider>
      <DictationStatus dictation={dictation} />
      <textarea ref={field} aria-label="Message" value={draft} onChange={(e) => setDraft(e.target.value)} />
      <MicButton dictation={dictation} />
    </TooltipProvider>
  );
}

const hold = (target: Element = document.body) => {
  fireEvent.keyDown(target, rightOption);
  act(() => void vi.advanceTimersByTime(HOLD_DELAY_MS));
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(startDictation).mockClear();
  vi.mocked(stopDictation).mockClear();
  vi.mocked(cancelDictation).mockClear();
  act(() => store.reset());
  setPrefs({ shortcuts: MAC_DICTATION });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("holding Right Option to dictate into the composer", () => {
  it("opens the mic while the key is held and closes it on release", () => {
    render(<Composer />);
    hold(screen.getByLabelText("Message"));
    expect(startDictation).toHaveBeenCalledWith("tab-1");
    expect(screen.queryByTestId("dictation-status")).toBeNull();
    expect(screen.getByRole("button", { name: "Stop dictating" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyUp(screen.getByLabelText("Message"), { key: "Alt", code: "AltRight" });
    expect(stopDictation).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/^Listening/)).toBeNull();
  });

  it("works from anywhere in the window, not only with the composer focused", () => {
    render(<Composer />);
    hold(document.body);
    expect(startDictation).toHaveBeenCalledWith("tab-1");
    fireEvent.keyUp(document.body, { key: "Alt", code: "AltRight" });
    expect(stopDictation).toHaveBeenCalledTimes(1);
  });

  it("never opens the mic for a Right Option combination, and lets it type", () => {
    render(<Composer />);
    const field = screen.getByLabelText("Message");
    fireEvent.keyDown(field, rightOption);
    const typed = fireEvent.keyDown(field, { key: "´", code: "KeyE", altKey: true });
    act(() => void vi.advanceTimersByTime(HOLD_DELAY_MS * 4));
    fireEvent.keyUp(field, { key: "Alt", code: "AltRight" });
    expect(startDictation).not.toHaveBeenCalled();
    expect(stopDictation).not.toHaveBeenCalled();
    // Not prevented: the character is typed.
    expect(typed).toBe(true);
  });

  it("stops a dictation the hold started when another key is pressed", () => {
    render(<Composer />);
    const field = screen.getByLabelText("Message");
    hold(field);
    expect(startDictation).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(field, { key: "∫", code: "KeyB", altKey: true });
    expect(stopDictation).toHaveBeenCalledTimes(1);
    fireEvent.keyUp(field, { key: "Alt", code: "AltRight" });
    expect(stopDictation).toHaveBeenCalledTimes(1);
  });

  it("leaves Left Option alone", () => {
    render(<Composer />);
    fireEvent.keyDown(screen.getByLabelText("Message"), { key: "Alt", code: "AltLeft", altKey: true });
    act(() => void vi.advanceTimersByTime(HOLD_DELAY_MS * 4));
    expect(startDictation).not.toHaveBeenCalled();
  });

  it("keeps ⇧⌘D as a toggle, which a hold and its release do not stop", () => {
    render(<Composer />);
    fireEvent.keyDown(document.body, { key: "D", code: "KeyD", ctrlKey: true, shiftKey: true });
    expect(startDictation).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("dictation-status")).toBeNull();
    expect(screen.getByRole("button", { name: "Stop dictating" }).getAttribute("aria-pressed")).toBe("true");
    hold();
    fireEvent.keyUp(document.body, { key: "Alt", code: "AltRight" });
    expect(stopDictation).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "D", code: "KeyD", ctrlKey: true, shiftKey: true });
    expect(stopDictation).toHaveBeenCalledTimes(1);
  });

  it("belongs to the active tab's composer only", () => {
    render(<Composer enabled={false} />);
    hold();
    fireEvent.keyDown(document.body, { key: "D", code: "KeyD", ctrlKey: true, shiftKey: true });
    expect(startDictation).not.toHaveBeenCalled();
  });

  it("follows a change of key at once", () => {
    render(<Composer />);
    expect(startDictation).not.toHaveBeenCalled();
    act(() => setPrefs({ shortcuts: { "composer.dictate": ["mod+shift+m"] } }));
    hold();
    expect(startDictation).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "M", code: "KeyM", ctrlKey: true, shiftKey: true });
    expect(startDictation).toHaveBeenCalledTimes(1);
  });

  it("supports press-and-hold pointer push-to-talk on MicButton while keeping quick click as a toggle", () => {
    render(<Composer />);
    const mic = screen.getByTestId("composer-mic-button");

    // Quick click (< 220ms) toggles dictation on and leaves it active after release.
    fireEvent.pointerDown(mic, { button: 0, pointerId: 1 });
    act(() => void vi.advanceTimersByTime(POINTER_PTT_HOLD_MS - 50));
    fireEvent.pointerUp(window, { pointerId: 1 });
    fireEvent.click(mic);
    expect(startDictation).toHaveBeenCalledTimes(1);
    expect(stopDictation).not.toHaveBeenCalled();
    expect(mic.getAttribute("data-dictation-ptt")).toBeNull();
    expect(screen.queryByTestId("dictation-ptt-indicator")).toBeNull();

    // Clicking again stops toggle dictation.
    fireEvent.click(mic);
    expect(stopDictation).toHaveBeenCalledTimes(1);

    // Press-and-hold >= 220ms enters PTT mode with visible indicator and stops on release.
    fireEvent.pointerDown(mic, { button: 0, pointerId: 2 });
    act(() => void vi.advanceTimersByTime(POINTER_PTT_HOLD_MS));
    expect(startDictation).toHaveBeenCalledTimes(2);
    expect(mic.getAttribute("data-dictation-ptt")).toBe("true");
    expect(screen.getByTestId("dictation-ptt-indicator").textContent).toBe("PTT");

    // Releasing stops PTT and suppresses the synthetic click so dictation does not restart.
    fireEvent.pointerUp(window, { pointerId: 2 });
    fireEvent.click(mic);
    expect(stopDictation).toHaveBeenCalledTimes(2);
    expect(startDictation).toHaveBeenCalledTimes(2);
  });

  it("cancels active dictation on Escape", () => {
    render(<Composer />);
    const mic = screen.getByTestId("composer-mic-button");
    fireEvent.click(mic);
    expect(startDictation).toHaveBeenCalledTimes(1);

    const cancelled = fireEvent.keyDown(window, { key: "Escape" });
    expect(cancelled).toBe(false); // preventDefault was called
    expect(cancelDictation).toHaveBeenCalledTimes(1);
    expect(stopDictation).not.toHaveBeenCalled();
  });
});
