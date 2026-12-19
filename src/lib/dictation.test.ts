import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];
let openMicrophone: () => void = () => {};
const handlers: ((e: { payload: { kind: string } }) => void)[] = [];

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn((command: string) => {
    calls.push(command);
    if (command === "dictation_start") return new Promise<void>((resolve) => (openMicrophone = resolve));
    return Promise.resolve();
  }),
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_name: string, handler: (e: { payload: { kind: string } }) => void) => {
    handlers.push(handler);
    return () => {};
  }),
}));
vi.mock("./transcriptionInput", () => ({ isTranscriptionInputSaving: () => false }));

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const commands = () => calls.filter((command) => command.startsWith("dictation_"));

describe("stopping a dictation that is still starting (a key held to talk, released early)", () => {
  beforeEach(() => {
    vi.resetModules();
    calls.length = 0;
    handlers.length = 0;
  });

  it("sends the stop only after the microphone is open, so it is never left on", async () => {
    const { startDictation, stopDictation } = await import("./dictation");
    expect(startDictation("tab-1")).toBe(1);
    await flush();
    expect(commands()).toEqual(["dictation_start"]);

    const stopped = stopDictation();
    await flush();
    // The start has not come back: a stop now would find nothing to stop.
    expect(commands()).toEqual(["dictation_start"]);

    openMicrophone();
    await stopped;
    expect(commands()).toEqual(["dictation_start", "dictation_stop"]);
  });

  it("does not show Listening again when the microphone opens after the release", async () => {
    const { startDictation, stopDictation, useDictation } = await import("./dictation");
    const { renderHook, act } = await import("@testing-library/react");
    const { result } = renderHook(() => useDictation());
    await act(async () => {
      startDictation("tab-1");
      await flush();
    });
    let stopped!: Promise<void>;
    act(() => {
      stopped = stopDictation();
    });
    expect(result.current.phase).toBe("finishing");
    act(() => handlers[0]({ payload: { kind: "listening" } }));
    expect(result.current.phase).toBe("finishing");
    await act(async () => {
      openMicrophone();
      await stopped;
      handlers[0]({ payload: { kind: "stopped" } });
    });
    expect(result.current.phase).toBe("idle");
    // The next dictation listens as usual.
    await act(async () => {
      startDictation("tab-1");
      await flush();
      handlers[0]({ payload: { kind: "listening" } });
    });
    expect(result.current.phase).toBe("listening");
  });

  it("preserves a structured microphone permission error event when dictation_start also rejects", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      calls.push(command);
      if (command === "dictation_start") {
        handlers[0]?.({
          payload: {
            kind: "error",
            settings: "microphone",
            message: "Turn TerminalX on in System Settings.",
          } as { kind: string },
        });
        throw { message: "raw rejection" };
      }
      return undefined;
    });
    const { startDictation, useDictation } = await import("./dictation");
    const { renderHook, act } = await import("@testing-library/react");
    const { result } = renderHook(() => useDictation());

    await act(async () => {
      startDictation("tab-1");
      await flush();
    });

    expect(result.current.phase).toBe("idle");
    expect(result.current.settings).toBe("microphone");
    expect(result.current.error).toBe("Turn TerminalX on in System Settings.");
  });
});

describe("Windows / WebView2 Web Speech fallback", () => {
  const originalSpeechRecognition = (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
  const originalWebkitSpeechRecognition = (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;

  beforeEach(() => {
    vi.resetModules();
    calls.length = 0;
    handlers.length = 0;
    delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
    delete (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;
  });

  afterEach(() => {
    if (originalSpeechRecognition === undefined) {
      delete (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition;
    } else {
      (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition = originalSpeechRecognition;
    }
    if (originalWebkitSpeechRecognition === undefined) {
      delete (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;
    } else {
      (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition = originalWebkitSpeechRecognition;
    }
  });

  it("exposes available=true with Web Speech fallback when native dictation_available is false", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      calls.push(command);
      if (command === "dictation_available") return false;
      return undefined;
    });

    let instance: {
      continuous: boolean;
      interimResults: boolean;
      onstart: (() => void) | null;
      onresult: ((e: unknown) => void) | null;
      onerror: ((e: unknown) => void) | null;
      onend: (() => void) | null;
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      abort: ReturnType<typeof vi.fn>;
    } | null = null;

    class FakeSpeechRecognition {
      continuous = false;
      interimResults = false;
      lang = "";
      onstart: (() => void) | null = null;
      onresult: ((e: unknown) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      onend: (() => void) | null = null;
      start = vi.fn(() => {
        this.onstart?.();
      });
      stop = vi.fn(() => {
        this.onend?.();
      });
      abort = vi.fn(() => {
        this.onend?.();
      });
      constructor() {
        instance = this;
      }
    }

    (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition = FakeSpeechRecognition;

    const { dictationAvailable, startDictation, stopDictation, useDictation, formatDictationElapsed } = await import("./dictation");
    const { renderHook, act } = await import("@testing-library/react");
    const { result } = renderHook(() => useDictation());

    expect(await dictationAvailable()).toBe(true);
    expect(result.current.available).toBe(true);
    expect(result.current.engine).toBe("Web Speech");
    expect(formatDictationElapsed(4)).toBe("0:04");
    expect(formatDictationElapsed(65)).toBe("1:05");

    await act(async () => {
      startDictation("new-session");
      await flush();
    });

    expect(instance).not.toBeNull();
    expect(instance!.continuous).toBe(true);
    expect(instance!.interimResults).toBe(true);
    expect(result.current.phase).toBe("listening");

    act(() => {
      instance!.onresult?.({
        resultIndex: 0,
        results: {
          length: 1,
          0: { isFinal: false, length: 1, 0: { transcript: "hello world" } },
        },
      });
    });
    expect(result.current.text).toBe("hello world");

    act(() => {
      instance!.onresult?.({
        resultIndex: 0,
        results: {
          length: 1,
          0: { isFinal: true, length: 1, 0: { transcript: "hello world." } },
        },
      });
    });
    expect(result.current.text).toBe("hello world.");

    await act(async () => {
      await stopDictation();
    });
    expect(instance!.stop).toHaveBeenCalledTimes(1);
    expect(result.current.phase).toBe("idle");
  });

  it("returns available=false when both native dictation and Web Speech are unavailable", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      calls.push(command);
      if (command === "dictation_available") return false;
      return undefined;
    });
    const { dictationAvailable } = await import("./dictation");
    expect(await dictationAvailable()).toBe(false);
  });
});

describe("multi-window event isolation and cancelDictation", () => {
  beforeEach(() => {
    vi.resetModules();
    calls.length = 0;
    handlers.length = 0;
  });

  afterEach(async () => {
    const { setAppWindowForTest } = await import("./appWindow");
    setAppWindowForTest(null);
  });

  it("ignores dictation events originating from another window and handles active-in-another-window gracefully", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    const invokedArgs: unknown[] = [];
    vi.mocked(invoke).mockImplementation(async (command: string, args?: unknown) => {
      calls.push(command);
      invokedArgs.push(args);
      if (command === "dictation_available") return true;
      return undefined;
    });
    const { setAppWindowForTest } = await import("./appWindow");
    setAppWindowForTest("floating");

    const { dictationAvailable, startDictation, useDictation, OTHER_WINDOW_DICTATION_ERROR } = await import("./dictation");
    const { renderHook, act } = await import("@testing-library/react");
    const { result } = renderHook(() => useDictation());

    await act(async () => {
      await dictationAvailable();
      await flush();
    });
    expect(handlers.length).toBeGreaterThan(0);

    // Main window starts dictating: floating window must NOT enter listening or receive text.
    act(() => {
      handlers[0]({ payload: { kind: "listening", window: "main" } as { kind: string } });
      handlers[0]({ payload: { kind: "partial", text: "secret main text", window: "main" } as { kind: string } });
    });
    expect(result.current.phase).toBe("idle");
    expect(result.current.text).toBe("");
    expect(result.current.externalWindow).toBe("main");

    // Trying to start dictation in floating while main is active degrades gracefully.
    let started: number | null = null;
    act(() => {
      started = startDictation("floating-tab");
    });
    expect(started).toBeNull();
    expect(result.current.error).toBe(OTHER_WINDOW_DICTATION_ERROR);
    expect(commands()).not.toContain("dictation_start");

    // Once main stops, floating clears externalWindow and can start cleanly with window="floating".
    act(() => {
      handlers[0]({ payload: { kind: "stopped", window: "main" } as { kind: string } });
    });
    expect(result.current.externalWindow).toBeNull();
    expect(result.current.error).toBeNull();

    await act(async () => {
      expect(startDictation("floating-tab")).toBe(1);
      await flush();
    });
    const startIdx = calls.indexOf("dictation_start");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(invokedArgs[startIdx]).toMatchObject({ personalization: { target: "floating-tab", window: "floating" } });
  });

  it("cancelDictation returns to idle immediately and suppresses trailing events until stopped", async () => {
    const { invoke } = await import("@tauri-apps/api/core");
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      calls.push(command);
      return undefined;
    });
    const { startDictation, cancelDictation, useDictation } = await import("./dictation");
    const { renderHook, act } = await import("@testing-library/react");
    const { result } = renderHook(() => useDictation());

    await act(async () => {
      startDictation("tab-1");
      await flush();
      handlers[0]({ payload: { kind: "listening" } });
      handlers[0]({ payload: { kind: "partial", text: "discard me" } as { kind: string } });
    });
    expect(result.current.text).toBe("discard me");

    await act(async () => {
      await cancelDictation();
    });
    expect(result.current.phase).toBe("idle");
    expect(result.current.text).toBe("");
    expect(commands()).toEqual(["dictation_start", "dictation_stop"]);

    // Trailing final from the cancelled session must not leak into state.
    act(() => {
      handlers[0]({ payload: { kind: "final", text: "discard me completely" } as { kind: string } });
      handlers[0]({ payload: { kind: "stopped" } });
    });
    expect(result.current.text).toBe("");
    expect(result.current.phase).toBe("idle");
  });
});
