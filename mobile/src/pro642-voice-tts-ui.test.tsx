// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@terminalx/portable/events";
import SessionScreen from "../app/session/[sessionId]";
import NewSessionScreen from "../app/session/new";
import CloudWorkspaceScreen from "../app/cloud/[workspaceId]";
import { MAX_VOICE_PCM_CHUNK_BYTES, type DuplexVoiceSnapshot } from "@mobile/voice/duplex-transport";
import type { ReadAloudSnapshot } from "@mobile/voice/read-aloud";
import { TranscriptList } from "@mobile/ui/TranscriptList";
import { VoiceModeBar, voiceBackendLabel } from "@mobile/ui/voice/VoiceModeBar";
import { formatReadAloudTime, ReadingAloudBar } from "@mobile/ui/voice/ReadingAloudBar";
import { clearTranscriptCaches } from "@mobile/data/transcript-cache";
import { forgetConversationState } from "@mobile/state/conversation-state";
import { themePalette } from "@mobile/ui/theme";

const waitFor = <T,>(cb: () => T | Promise<T>, opts?: { timeout?: number; interval?: number }) =>
  vi.waitFor(cb, { interval: 1, ...opts });

const mocks = vi.hoisted(() => ({
  params: { sessionId: "s-voice", tabId: "t-voice", hostId: "mac-voice" } as Record<string, string>,
  storage: new Map<string, string>(),
  app: {} as any,
  catalog: null as any,
  scheme: "dark" as "dark" | "light",
  push: vi.fn(),
  back: vi.fn(),
  replace: vi.fn(),
  setParams: vi.fn(),
  openSettings: vi.fn(),
  speechListeners: new Map<string, (event: any) => void>(),
  speechStart: vi.fn(),
  speechStop: vi.fn(),
  speechAbort: vi.fn(),
  speechRequestPerms: vi.fn(async () => ({ granted: true })),
  webSpeak: vi.fn(),
  webCancel: vi.fn(),
  webPause: vi.fn(),
  webResume: vi.fn(),
}));

vi.mock("expo-router", () => ({
  Stack: { Screen: () => null },
  useLocalSearchParams: () => mocks.params,
  useRouter: () => ({ push: mocks.push, back: mocks.back, replace: mocks.replace, setParams: mocks.setParams }),
  useFocusEffect: () => undefined,
}));
vi.mock("@mobile/state/AppProvider", () => ({ useApp: () => mocks.app }));
vi.mock("@mobile/cloud/CloudProvider", () => ({
  useCloudCatalog: () => mocks.catalog,
  useCatalogSnapshot: (catalog: any) =>
    catalog?.getSnapshot() ?? { organizations: [], loading: false, error: null, refreshedAt: null, saved: false, titles: {} },
}));
vi.mock("@mobile/ui/CloudBotQuestions", () => ({ CloudBotQuestions: () => null }));
vi.mock("@mobile/ui/StartAgentSheet", () => ({ StartAgentSheet: () => null }));
vi.mock("@mobile/ui/LaunchProgress", () => ({ LaunchProgress: () => null }));
vi.mock("@mobile/components/SessionChangesModal", () => ({
  SessionChangesModal: () => null,
  hostWorkspaceRpcClient: () => null,
}));
vi.mock("@mobile/ui/theme", async (actual) => {
  const real = await actual<typeof import("@mobile/ui/theme")>();
  return {
    ...real,
    useTheme: () => ({ name: "Den" as const, palette: real.themePalette("Den", mocks.scheme), setName: vi.fn() }),
  };
});
vi.mock("@mobile/ui/choices", () => ({ showChoices: vi.fn() }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn(async () => true), hasImageAsync: async () => false, getImageAsync: async () => null }));
vi.mock("expo-document-picker", () => ({ getDocumentAsync: vi.fn() }));
vi.mock("expo-image-picker", () => ({ launchImageLibraryAsync: vi.fn(), launchCameraAsync: vi.fn(), requestCameraPermissionsAsync: vi.fn(async () => ({ granted: true })) }));
vi.mock("expo-file-system", () => ({ File: class { async base64() { return ""; } } }));
vi.mock("expo-crypto", () => ({ randomUUID: () => "draft-voice-1" }));
vi.mock("expo-speech-recognition", () => ({
  ExpoSpeechRecognitionModule: {
    start: mocks.speechStart,
    stop: mocks.speechStop,
    abort: mocks.speechAbort,
    requestPermissionsAsync: mocks.speechRequestPerms,
    isRecognitionAvailable: () => true,
  },
  useSpeechRecognitionEvent: (name: string, handler: (event: any) => void) => {
    mocks.speechListeners.set(name, handler);
  },
}));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: vi.fn(async (key: string) => mocks.storage.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { mocks.storage.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { mocks.storage.delete(key); }),
    getAllKeys: vi.fn(async () => [...mocks.storage.keys()]),
    multiGet: vi.fn(async (keys: string[]) => keys.map((key) => [key, mocks.storage.get(key) ?? null])),
    multiSet: vi.fn(async (pairs: [string, string][]) => { for (const [k, v] of pairs) mocks.storage.set(k, v); }),
    multiRemove: vi.fn(async (keys: string[]) => { for (const k of keys) mocks.storage.delete(k); }),
  },
}));
vi.mock("react-native", () => {
  const flatten = (style: unknown): Record<string, unknown> =>
    Array.isArray(style) ? Object.assign({}, ...style.map(flatten)) : style && typeof style === "object" ? (style as Record<string, unknown>) : {};
  const Box = ({ children, testID, accessibilityLabel, accessibilityRole, accessibilityValue, style }: any) => {
    const flat = flatten(style);
    return (
      <div
        data-testid={testID}
        aria-label={accessibilityLabel}
        role={accessibilityRole}
        aria-valuenow={accessibilityValue?.now}
        data-bg={typeof flat.backgroundColor === "string" ? flat.backgroundColor : undefined}
      >
        {children}
      </div>
    );
  };
  return {
    useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
    useColorScheme: () => mocks.scheme,
    AppState: { currentState: "active" },
    AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove: () => undefined }) },
    Animated: { View: Box, Value: class { setValue() {} interpolate() { return "0deg"; } }, loop: () => ({ start: () => undefined, stop: () => undefined }), timing: () => ({}) },
    Easing: { linear: (v: number) => v },
    Linking: { openSettings: mocks.openSettings },
    View: Box,
    Text: Box,
    ScrollView: Box,
    KeyboardAvoidingView: Box,
    Keyboard: { addListener: () => ({ remove: () => undefined }), isVisible: () => false, dismiss: () => undefined },
    PanResponder: { create: () => ({ panHandlers: {} }) },
    ActivityIndicator: () => null,
    Alert: { alert: vi.fn() },
    Modal: ({ visible, children }: any) => (visible ? <div role="dialog">{children}</div> : null),
    Image: ({ source, accessibilityLabel }: any) => <img alt={accessibilityLabel} src={source?.uri} />,
    Platform: { OS: "ios", Version: "26.1", select: ({ ios, default: d }: any) => ios ?? d },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    Pressable: ({ children, onPress, onPressIn, onPressOut, disabled, accessibilityLabel, accessibilityState, testID, style }: any) => {
      const flat = flatten(typeof style === "function" ? style({ pressed: false }) : style);
      return (
        <button
          type="button"
          data-testid={testID}
          disabled={disabled}
          aria-label={accessibilityLabel}
          aria-pressed={accessibilityState?.selected}
          aria-checked={accessibilityState?.checked}
          data-bg={typeof flat.backgroundColor === "string" ? flat.backgroundColor : undefined}
          onClick={disabled ? undefined : onPress}
          onMouseDown={disabled ? undefined : onPressIn}
          onMouseUp={disabled ? undefined : onPressOut}
        >
          {typeof children === "function" ? children({ pressed: false }) : children}
        </button>
      );
    },
    TextInput: ({ value, onChangeText, placeholder, accessibilityLabel, editable = true }: any) => (
      <input
        aria-label={accessibilityLabel}
        value={value ?? ""}
        disabled={!editable}
        placeholder={placeholder}
        onInput={(e) => onChangeText?.(e.currentTarget.value)}
      />
    ),
    FlatList: ({ data = [], renderItem, keyExtractor, ListHeaderComponent, ListEmptyComponent, ListFooterComponent }: any) => (
      <div>
        {ListHeaderComponent}
        {data.length
          ? data.map((item: unknown, index: number) => (
              <div key={keyExtractor ? keyExtractor(item, index) : index}>{renderItem({ item, index })}</div>
            ))
          : ListEmptyComponent}
        {ListFooterComponent}
      </div>
    ),
  };
});
vi.mock("@mobile/ui/primitives", () => ({
  Button: ({ label, onPress, disabled }: any) => <button type="button" disabled={disabled} onClick={onPress}>{label}</button>,
  Card: ({ children }: any) => <div>{children}</div>,
  Screen: ({ children }: any) => <div>{children}</div>,
  SectionTitle: ({ children }: any) => <div>{children}</div>,
  EmptyState: ({ title, detail }: any) => <div>{title}{detail}</div>,
  StatusDot: () => null,
}));

function makeVoiceSnapshot(overrides: Partial<DuplexVoiceSnapshot> = {}): DuplexVoiceSnapshot {
  return {
    phase: "listening",
    active: true,
    starting: false,
    isMuted: false,
    isCapturePaused: false,
    echoCancellationActive: true,
    vadMode: "hands_free",
    vadPhase: "speaking",
    speechActive: true,
    bargeInEnabled: true,
    backend: "two-way-audio-apple-speech",
    capabilities: {
      hasTwoWayAudio: true,
      hasHardwareEchoCancellation: true,
      hasIos26OnDeviceAppleSpeech: true,
      recommendedBackend: "two-way-audio-apple-speech",
      fallbackReason: null,
    },
    hostSupported: true,
    hostStatus: null,
    voiceSessionId: "vs-1",
    sessionId: "s-voice",
    tabId: "t-voice",
    sampleRateHz: 16_000,
    inputLevel: 0.45,
    rms: 0.4,
    audioRoute: "speaker",
    audioRouteNotice: null,
    interruptionReason: null,
    chunksSent: 4,
    bargeInCount: 0,
    latestTranscript: null,
    lastError: null,
    ...overrides,
  };
}

function makeReadAloudSnapshot(overrides: Partial<ReadAloudSnapshot> = {}): ReadAloudSnapshot {
  return {
    state: "playing",
    messageId: "text:2",
    spokenText: "I audited the iOS audio session teardown path.",
    source: "host_chunks_device_tts",
    engine: "apple",
    truncated: false,
    rate: 1.0,
    voiceId: null,
    chunks: [{ index: 0, text: "I audited the iOS audio session teardown path.", startMs: 0, durationMs: 72_000 }],
    currentChunkIndex: 0,
    elapsedMs: 24_000,
    estimatedDurationMs: 72_000,
    progress: 24_000 / 72_000,
    error: null,
    ...overrides,
  };
}

const sampleEvents: AgentEvent[] = [
  { id: "e1", sessionId: "s-voice", tabId: "t-voice", harness: "claude", seq: 1, ts: "2026-12-12T10:00:00Z", payload: { type: "user_message", text: "Check the audio session teardown", queued: false } },
  { id: "e2", sessionId: "s-voice", tabId: "t-voice", harness: "claude", seq: 2, ts: "2026-12-12T10:01:00Z", payload: { type: "assistant_text", text: "Audio session teardown now flushes queued PCM buffers cleanly." } },
  { id: "e3", sessionId: "s-voice", tabId: "t-voice", harness: "claude", seq: 3, ts: "2026-12-12T10:02:00Z", payload: { type: "turn_completed", status: "ok", authFailed: false } },
];

let root: Root;
let container: HTMLDivElement;
let hostCounter = 0;

function makeSessionApp(opts: { voiceDuplex?: boolean; scope?: "driver" | "viewer" } = {}) {
  const hostId = `mac-voice-${++hostCounter}`;
  mocks.params = { sessionId: "s-voice", tabId: "t-voice", hostId };
  const voiceDuplex = opts.voiceDuplex ?? true;
  const scope = opts.scope ?? "driver";
  const host = { id: hostId, label: "Mac Studio", hostName: "studio", provenance: { kind: "explicit" } };
  return {
    ready: true,
    session: null,
    hosts: [host],
    activeHost: host,
    connectionStage: "connected",
    connectionAttempt: 0,
    connectionEpoch: 1,
    sessions: [
      {
        id: "s-voice",
        title: "Voice Duplex",
        project: "terminalx",
        branch: "feat/voice-duplex",
        kind: "worktree",
        tabs: [{ id: "t-voice", title: "Claude", harness: "claude", status: "idle" }],
      },
    ],
    logs: [],
    connection: {
      onEvent: () => () => {},
      note: vi.fn(),
      reportError: vi.fn(),
      retryNow: vi.fn(),
    },
    refreshSessions: vi.fn(async () => undefined),
    api: {
      transport: () => "lan",
      reassemblesFragments: () => false,
      since: vi.fn(async () => ({ events: [], hasMore: false })),
      features: vi.fn(async () => (voiceDuplex ? { voiceDuplex: 1 } : {})),
      onFeaturesChanged: () => () => {},
      deviceScope: vi.fn(async () => scope),
      markRead: vi.fn(async () => undefined),
      tail: vi.fn(async () => ({ events: sampleEvents, hasMore: false })),
      subscribeSession: vi.fn((_s: string, _t: string, _onEvent: any, onReady?: () => void) => {
        onReady?.();
        return () => {};
      }),
      listNotes: vi.fn(async () => []),
      sendSession: vi.fn(async () => ({ sent: true })),
      hasVoiceDuplex: vi.fn(async () => voiceDuplex),
      voiceStatus: vi.fn(async () => ({
        available: true,
        active: false,
        state: "idle",
        voiceSessionId: null,
        sessionId: "s-voice",
        tabId: "t-voice",
        sampleRateHz: 16_000,
        maxChunkBytes: MAX_VOICE_PCM_CHUNK_BYTES,
        vadReady: true,
        sttReady: true,
        ttsReady: true,
        supportedSampleRates: [16_000, 24_000],
        sttEngines: ["apple"],
        ttsEngines: ["speech_chunks"],
      })),
      voiceStart: vi.fn(async ({ sessionId, tabId, vadMode, bargeInEnabled, sampleRateHz }: any) => ({
        ok: true as const,
        value: {
          voiceSessionId: "vs-live-1",
          sessionId,
          tabId: tabId ?? null,
          state: "listening" as const,
          sampleRateHz: sampleRateHz ?? 16_000,
          vadMode: vadMode ?? "hands_free",
          bargeInEnabled: bargeInEnabled ?? true,
          maxChunkBytes: MAX_VOICE_PCM_CHUNK_BYTES,
        },
      })),
      voiceStop: vi.fn(async ({ voiceSessionId }: any) => ({
        ok: true as const,
        value: {
          stopped: true,
          voiceSessionId: voiceSessionId ?? "vs-live-1",
          state: "idle" as const,
          finalTranscript: "ship the voice branch",
          durationMs: 1800,
        },
      })),
      voiceInterrupt: vi.fn(async ({ voiceSessionId }: any) => ({
        ok: true as const,
        value: {
          interrupted: true,
          voiceSessionId: voiceSessionId ?? "vs-live-1",
          state: "interrupted" as const,
        },
      })),
      voiceSendAudioChunk: vi.fn(async ({ voiceSessionId, seq }: any) => ({
        ok: true as const,
        value: {
          voiceSessionId,
          seq,
          acceptedBytes: 2,
          state: "listening" as const,
          vadPhase: "silence" as const,
          speechActive: false,
          bargeInDetected: false,
          utteranceEnded: false,
          rms: 0.1,
          transcript: null,
        },
      })),
      voiceTtsSynthesize: vi.fn(async ({ text }: any) => ({
        ok: true as const,
        value: {
          engine: "apple",
          fallbackMode: "device_tts" as const,
          spokenText: text,
          truncated: false,
          totalEstimatedDurationMs: 4200,
          chunks: [{ index: 0, text, startMs: 0, durationMs: 4200 }],
          audioMime: null,
          audioBase64: null,
          inlineLimitBytes: 524_288,
        },
      })),
    },
  };
}

const byTestId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const byLabel = (label: string) => container.querySelector(`[aria-label="${label}"]`) as HTMLElement | null;
const click = async (el: HTMLElement | null, name = "element") => {
  expect(el, `Missing ${name}`).not.toBeNull();
  await act(async () => { el!.click(); });
};

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  mocks.scheme = "dark";
  mocks.storage.clear();
  mocks.speechListeners.clear();
  mocks.speechStart.mockReset();
  mocks.speechStop.mockReset();
  mocks.speechAbort.mockReset();
  mocks.speechRequestPerms.mockReset().mockResolvedValue({ granted: true });
  mocks.openSettings.mockReset();
  mocks.webSpeak.mockReset();
  mocks.webCancel.mockReset();
  mocks.webPause.mockReset();
  mocks.webResume.mockReset();

  // Provide lightweight Web SpeechSynthesis stub for Read Aloud tests.
  (globalThis as any).speechSynthesis = {
    speak: mocks.webSpeak,
    cancel: mocks.webCancel,
    pause: mocks.webPause,
    resume: mocks.webResume,
  };
  (globalThis as any).SpeechSynthesisUtterance = class {
    rate = 1;
    onstart: (() => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((err: unknown) => void) | null = null;
    constructor(public text: string) {}
  };

  clearTranscriptCaches();
  forgetConversationState("");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("PRO-642: VoiceModeBar component", () => {
  it("renders all 5 phases, live waveform, PTT mode toggle, and barge-in Interrupt CTA", async () => {
    const onStop = vi.fn();
    const onInterrupt = vi.fn();
    const onToggleMute = vi.fn();
    const onChangeVadMode = vi.fn();
    const onPttIn = vi.fn();
    const onPttOut = vi.fn();

    // 1. Speaking phase with barge-in Interrupt CTA
    await act(async () => {
      root.render(
        <VoiceModeBar
          snapshot={makeVoiceSnapshot({ phase: "speaking", vadMode: "hands_free" })}
          agentName="Claude"
          onStop={onStop}
          onInterrupt={onInterrupt}
          onToggleMute={onToggleMute}
          onChangeVadMode={onChangeVadMode}
        />,
      );
    });
    expect(byTestId("voice-mode-phase-badge")?.textContent).toContain("Speaking");
    expect(byTestId("voice-mode-waveform")).not.toBeNull();
    expect(container.textContent).toContain("Speak anytime to interrupt");
    expect(voiceBackendLabel("two-way-audio-apple-speech", true)).toBe("Apple Speech · AEC");

    await click(byTestId("voice-mode-interrupt"), "Interrupt");
    expect(onInterrupt).toHaveBeenCalledTimes(1);

    await click(byTestId("voice-mode-mute"), "Mute");
    expect(onToggleMute).toHaveBeenCalledTimes(1);

    await click(byTestId("voice-mode-vad-toggle"), "VAD toggle");
    expect(onChangeVadMode).toHaveBeenCalledWith("push_to_talk");

    await click(byTestId("voice-mode-stop"), "Stop");
    expect(onStop).toHaveBeenCalledTimes(1);

    // 2. Push-to-Talk + Listening with partial transcript
    await act(async () => {
      root.render(
        <VoiceModeBar
          snapshot={makeVoiceSnapshot({
            phase: "listening",
            vadMode: "push_to_talk",
            latestTranscript: "Rerun the iOS audio unit tests",
          })}
          onStop={onStop}
          onInterrupt={onInterrupt}
          onToggleMute={onToggleMute}
          onChangeVadMode={onChangeVadMode}
          onPushToTalkPressIn={onPttIn}
          onPushToTalkPressOut={onPttOut}
        />,
      );
    });
    expect(byTestId("voice-mode-phase-badge")?.textContent).toContain("Listening");
    expect(container.textContent).toContain("Rerun the iOS audio unit tests");
    const ptt = byTestId("voice-mode-ptt-button");
    expect(ptt).not.toBeNull();
    await act(async () => {
      ptt!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      ptt!.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    expect(onPttIn).toHaveBeenCalledTimes(1);
    expect(onPttOut).toHaveBeenCalledTimes(1);

    // 3. Processing, Interrupted, and Idle phases
    for (const [phase, expected] of [
      ["processing", "Processing"],
      ["interrupted", "Interrupted"],
      ["idle", "Idle"],
    ] as const) {
      await act(async () => {
        root.render(
          <VoiceModeBar
            snapshot={makeVoiceSnapshot({ phase, active: phase !== "idle" })}
            showWhenIdle={phase === "idle"}
            onStart={vi.fn()}
            onStop={onStop}
            onInterrupt={onInterrupt}
            onToggleMute={onToggleMute}
            onChangeVadMode={onChangeVadMode}
          />,
        );
      });
      expect(byTestId("voice-mode-phase-badge")?.textContent).toContain(expected);
    }
  });

  it("renders mic-denied and Bluetooth audio-route recovery banners in Dark and Light Den themes", async () => {
    const onResume = vi.fn();
    const onOpenSettings = vi.fn();
    mocks.scheme = "light";

    await act(async () => {
      root.render(
        <VoiceModeBar
          snapshot={makeVoiceSnapshot({
            active: false,
            phase: "idle",
            audioRoute: "bluetooth",
            audioRouteNotice: "Audio routed to Bluetooth (AirPods Pro).",
            interruptionReason: "capture_paused",
            lastError: "Microphone permission is required for full-duplex voice mode.",
          })}
          onStop={vi.fn()}
          onInterrupt={vi.fn()}
          onToggleMute={vi.fn()}
          onChangeVadMode={vi.fn()}
          onResume={onResume}
          onOpenSettings={onOpenSettings}
        />,
      );
    });

    const micBanner = byTestId("voice-mic-denied-banner");
    expect(micBanner).not.toBeNull();
    expect(micBanner!.textContent).toContain("Microphone access denied");
    await click(byTestId("voice-open-settings"), "Open Settings");
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    const routeBanner = byTestId("voice-audio-route-banner");
    expect(routeBanner).not.toBeNull();
    expect(routeBanner!.textContent).toContain("AirPods Pro");
    await click(byTestId("voice-route-resume"), "Resume");
    expect(onResume).toHaveBeenCalledTimes(1);

    // Verify Light Den palette was applied (card background is #ffffff)
    const lightDen = themePalette("Den", "light");
    expect(byTestId("voice-open-settings")?.getAttribute("data-bg")).toBe(lightDen.card);
  });
});

describe("PRO-642: ReadingAloudBar component", () => {
  it("formats elapsed/estimated duration, updates progress, and fires Pause/Resume, Rate, and Stop", async () => {
    expect(formatReadAloudTime(0)).toBe("0:00");
    expect(formatReadAloudTime(24_000)).toBe("0:24");
    expect(formatReadAloudTime(72_000)).toBe("1:12");

    const onTogglePause = vi.fn();
    const onStop = vi.fn();
    const onChangeRate = vi.fn();

    await act(async () => {
      root.render(
        <ReadingAloudBar
          snapshot={makeReadAloudSnapshot()}
          speakerLabel="Claude"
          onTogglePause={onTogglePause}
          onStop={onStop}
          onChangeRate={onChangeRate}
        />,
      );
    });

    expect(byTestId("reading-aloud-bar")).not.toBeNull();
    expect(byTestId("read-aloud-duration")?.textContent).toBe("0:24 / 1:12");
    expect(byTestId("read-aloud-progress")?.getAttribute("aria-valuenow")).toBe("33");
    expect(container.textContent).toContain("Claude");

    await click(byTestId("read-aloud-toggle-pause"), "Pause");
    expect(onTogglePause).toHaveBeenCalledTimes(1);

    await click(byTestId("read-aloud-rate"), "Rate");
    expect(onChangeRate).toHaveBeenCalledWith(1.25);

    await click(byTestId("read-aloud-stop"), "Stop");
    expect(onStop).toHaveBeenCalledTimes(1);

    // Idle hides the bar completely
    await act(async () => {
      root.render(
        <ReadingAloudBar
          snapshot={makeReadAloudSnapshot({ state: "idle" })}
          onTogglePause={onTogglePause}
          onStop={onStop}
        />,
      );
    });
    expect(byTestId("reading-aloud-bar")).toBeNull();
  });
});

describe("PRO-642: TranscriptList Read aloud action", () => {
  it("exposes Read aloud on assistant messages only and highlights the active item", async () => {
    const onReadAloud = vi.fn();
    const items = [
      { id: "u-1", role: "user", text: "Explain barge-in" },
      { id: "a-1", role: "assistant", text: "Barge-in flushes playback immediately." },
    ];

    await act(async () => {
      root.render(
        <TranscriptList
          data={items}
          keyExtractor={(item) => item.id}
          renderItem={({ item }) => <span>{item.text}</span>}
          onReadAloud={onReadAloud}
          readingItemId={null}
        />,
      );
    });

    expect(byTestId("read-aloud-action-u-1")).toBeNull();
    const action = byTestId("read-aloud-action-a-1");
    expect(action).not.toBeNull();
    expect(action!.textContent).toContain("Read aloud");
    await click(action, "Read aloud");
    expect(onReadAloud).toHaveBeenCalledWith("a-1", "Barge-in flushes playback immediately.");

    await act(async () => {
      root.render(
        <TranscriptList
          data={items}
          keyExtractor={(item) => item.id}
          renderItem={({ item }) => <span>{item.text}</span>}
          onReadAloud={onReadAloud}
          readingItemId="a-1"
          readingPaused={false}
        />,
      );
    });
    expect(byTestId("read-aloud-action-a-1")?.getAttribute("aria-pressed")).toBe("true");
    expect(byTestId("read-aloud-action-a-1")?.textContent).toContain("Reading aloud");
  });
});

describe("PRO-642: SessionScreen Full-Duplex Voice Mode & Read Aloud integration", () => {
  it("gates Voice Mode on Driver + voiceDuplex:1, starts/interrupts/stops duplex mode, and reads assistant messages aloud", async () => {
    mocks.app = makeSessionApp({ voiceDuplex: true, scope: "driver" });
    await act(async () => { root.render(<SessionScreen />); });

    await waitFor(() => expect(byTestId("composer-voice-mode-button")).not.toBeNull());
    await waitFor(() => expect(container.textContent).toContain("Audio session teardown now flushes"));

    // Start Read Aloud on the assistant message
    const readBtn = container.querySelector('[data-testid^="read-aloud-action-"]') as HTMLElement | null;
    expect(readBtn).not.toBeNull();
    await click(readBtn, "Read aloud");
    await waitFor(() => expect(byTestId("reading-aloud-bar")).not.toBeNull());
    expect(mocks.app.api.voiceTtsSynthesize).toHaveBeenCalledTimes(1);
    expect(mocks.webSpeak).toHaveBeenCalledTimes(1);

    // Pause, Resume, and Stop Read Aloud
    await click(byTestId("read-aloud-toggle-pause"), "Pause TTS");
    await waitFor(() => expect(container.textContent).toContain("Paused"));
    await click(byTestId("read-aloud-stop"), "Stop TTS");
    await waitFor(() => expect(byTestId("reading-aloud-bar")).toBeNull());

    // Start Full-Duplex Voice Mode
    await click(byTestId("composer-voice-mode-button"), "Start Voice Mode");
    await waitFor(() => expect(byTestId("voice-mode-bar")).not.toBeNull());
    expect(mocks.app.api.voiceStart).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s-voice", tabId: "t-voice", vadMode: "hands_free", bargeInEnabled: true }),
    );
    expect(byTestId("composer-voice-mode-button")?.getAttribute("aria-pressed")).toBe("true");

    // Toggle to Push-to-Talk
    await click(byTestId("voice-mode-vad-toggle"), "Toggle PTT");
    await waitFor(() => expect(byTestId("voice-mode-ptt-button")).not.toBeNull());

    // Interrupt & Stop Voice Mode
    await click(byTestId("voice-mode-interrupt"), "Interrupt Voice");
    await waitFor(() => expect(mocks.app.api.voiceInterrupt).toHaveBeenCalledTimes(1));

    await click(byTestId("voice-mode-stop"), "Stop Voice");
    await waitFor(() => expect(byTestId("voice-mode-bar")).toBeNull());
    expect(mocks.app.api.voiceStop).toHaveBeenCalledTimes(1);
  });

  it("hides Voice Mode composer button for Viewer devices and older hosts without voiceDuplex", async () => {
    mocks.app = makeSessionApp({ voiceDuplex: true, scope: "viewer" });
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(container.textContent).toContain("Audio session teardown now flushes"));
    expect(byTestId("composer-voice-mode-button")).toBeNull();

    mocks.app = makeSessionApp({ voiceDuplex: false, scope: "driver" });
    await act(async () => { root.render(<SessionScreen />); });
    await waitFor(() => expect(container.textContent).toContain("Audio session teardown now flushes"));
    expect(byTestId("composer-voice-mode-button")).toBeNull();
  });
});

describe("PRO-642: Universal Dictation on New Session", () => {
  it("streams dictated text into the New Session prompt and shows mic-denied Settings recovery", async () => {
    const host = { id: "mac-new", label: "Mac Studio", hostName: "studio", provenance: { kind: "explicit" } };
    mocks.app = {
      ready: true,
      session: null,
      hosts: [host],
      activeHost: host,
      connectionStage: "connected",
      connectionAttempt: 0,
      sessions: [],
      logs: [],
      connection: { restart: vi.fn() },
      refreshSessions: vi.fn(async () => undefined),
      api: {
        features: vi.fn(async () => ({ sessionCreate: 1 })),
        onFeaturesChanged: () => () => {},
        hasSessionLifecycle: vi.fn(async () => false),
        newSessionOptions: vi.fn(async () => ({
          projects: [{ id: "p1", name: "terminalx", git: true, lastUsed: true }],
          agents: [
            {
              id: "claude",
              name: "Claude Code",
              available: true,
              installHint: "",
              effort: true,
              permissionModes: true,
              models: [{ id: "opus", label: "Opus", isDefault: true, efforts: ["high"], defaultEffort: "high" }],
            },
          ],
          modes: [{ id: "manual", label: "Ask every time" }],
          defaultMode: "manual",
          nativeCodex: false,
        })),
        createSession: vi.fn(),
      },
    };

    await act(async () => { root.render(<NewSessionScreen />); });
    await waitFor(() => expect(byTestId("new-session-dictate")).not.toBeNull());

    // Start dictation and stream spoken text
    await click(byTestId("new-session-dictate"), "Dictate");
    expect(byTestId("new-session-dictation-bar")).not.toBeNull();
    expect(byTestId("new-session-dictation-bar")?.textContent).toContain("Listening");

    await act(async () => {
      mocks.speechListeners.get("result")?.({ isFinal: true, results: [{ transcript: "Wire full-duplex voice bar" }] });
    });
    const field = byLabel("First message") as HTMLInputElement;
    expect(field.value).toBe("Wire full-duplex voice bar");

    await click(byLabel("Stop dictation"), "Stop dictation");
    expect(byTestId("new-session-dictation-bar")).toBeNull();
    expect(field.value).toBe("Wire full-duplex voice bar");

    // Denied mic permission shows actionable Settings button
    mocks.speechRequestPerms.mockResolvedValueOnce({ granted: false });
    await click(byTestId("new-session-dictate"), "Dictate denied");
    await waitFor(() => expect(byTestId("new-session-dictation-error")).not.toBeNull());
    await click(byTestId("new-session-dictation-settings"), "Open Settings");
    expect(mocks.openSettings).toHaveBeenCalledTimes(1);
  });
});

describe("PRO-642: Cloud Workspace Read Aloud & Universal Dictation", () => {
  it("reads assistant turns aloud with ReadingAloudBar and stops TTS cleanly when dictation begins", async () => {
    mocks.params = { workspaceId: "ws-voice", orgId: "org-voice" };
    const ws = {
      id: "ws-voice",
      orgId: "org-voice",
      name: "voice-cloud",
      state: "ready",
      provider: "box",
      createdBy: "u-me",
      you: { role: "manager" as const },
      repositories: [],
      launch: null,
    };
    const cloudSnapshot = {
      connection: { state: "connected" },
      problem: null,
      collab: {
        available: false,
        userId: "u-me",
        participants: [],
        leases: {},
        notes: {},
      },
      role: "manager",
      checkingAccess: false,
      canApprove: true,
      hasKey: true,
      interrupts: true,
      hasTerminal: false,
      capabilities: { hasFiles: false, hasGit: false, hasTerminal: false, hasSessionControls: false, hasAttachments: false },
      startOffer: "yes",
      tabs: [
        {
          tabId: "ct-1",
          sessionId: "cs-1",
          title: "Cloud Claude",
          status: "idle",
          source: "live",
          pendingPermissions: [],
          followUps: [],
          events: [
            { id: "ce1", sessionId: "cs-1", tabId: "ct-1", harness: "claude", seq: 1, ts: "2026-12-12T10:00:00Z", payload: { type: "user_message", text: "Summarize test results", queued: false } },
            { id: "ce2", sessionId: "cs-1", tabId: "ct-1", harness: "claude", seq: 2, ts: "2026-12-12T10:01:00Z", payload: { type: "assistant_text", text: "All cloud workspace voice and dictation specs passed." } },
            { id: "ce3", sessionId: "cs-1", tabId: "ct-1", harness: "claude", seq: 3, ts: "2026-12-12T10:02:00Z", payload: { type: "turn_completed", status: "ok", authFailed: false } },
          ],
          truncated: false,
          noKey: false,
          continuous: true,
          gone: false,
        },
      ],
      outbox: [],
      error: null,
    };
    const cloudSession = {
      client: { call: vi.fn(), mutate: vi.fn() },
      subscribe: () => () => undefined,
      getSnapshot: () => cloudSnapshot,
      view: vi.fn(() => () => undefined),
      send: vi.fn(async () => ({})),
      stop: vi.fn(async () => ({})),
      interrupt: vi.fn(async () => true),
      decide: vi.fn(async () => ({})),
      cancel: vi.fn(async () => undefined),
      dismiss: vi.fn(async () => undefined),
      typingIn: vi.fn(),
      postNote: vi.fn(async () => ({})),
      takeWheel: vi.fn(async () => undefined),
      releaseWheel: vi.fn(async () => undefined),
      takeOverWheel: vi.fn(async () => undefined),
      deliverHeld: vi.fn(async () => undefined),
      reconnect: vi.fn(),
    };
    const catalogSnapshot = {
      organizations: [{ organization: { orgId: "org-voice", name: "Acme" }, workspaces: [{ workspace: ws, latestOperation: null }] }],
      loading: false,
      error: null,
      refreshedAt: Date.now(),
      saved: true,
      titles: {},
    };
    mocks.catalog = {
      getSnapshot: () => catalogSnapshot,
      access: () => "ok",
      retain: () => () => undefined,
      watch: () => () => undefined,
      opened: () => cloudSession,
      workspace: () => ws,
      refresh: vi.fn(async () => undefined),
      start: vi.fn(async () => "started"),
      stop: vi.fn(async () => undefined),
      people: {
        subscribe: () => () => undefined,
        getVersion: () => 1,
        roster: vi.fn(async () => undefined),
        name: (id: string) => id,
      },
    };

    await act(async () => { root.render(<CloudWorkspaceScreen />); });
    await waitFor(() => expect(container.textContent).toContain("All cloud workspace voice and dictation specs passed."));

    // Trigger Read aloud on the cloud assistant turn
    const readBtn = container.querySelector('[data-testid^="read-aloud-action-"]') as HTMLElement | null;
    expect(readBtn).not.toBeNull();
    await click(readBtn, "Cloud Read aloud");
    await waitFor(() => expect(byTestId("reading-aloud-bar")).not.toBeNull());
    expect(mocks.webSpeak).toHaveBeenCalledTimes(1);

    // Starting dictation stops active Read Aloud cleanly and opens dictation bar
    await click(byTestId("cloud-dictate-button"), "Cloud Dictate");
    await waitFor(() => expect(byTestId("cloud-dictation-bar")).not.toBeNull());
    await waitFor(() => expect(byTestId("reading-aloud-bar")).toBeNull());
    expect(mocks.webCancel).toHaveBeenCalled();
  });
});
