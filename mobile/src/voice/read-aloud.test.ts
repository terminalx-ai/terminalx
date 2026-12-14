import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildLocalSpeechChunks,
  createReadAloudController,
  stripMarkdownForSpeech,
  type DeviceSpeechAdapter,
  type HostAudioPlayerAdapter,
  type ReadAloudHostApi,
  type SpeechSpeakOptions,
} from "./read-aloud";

afterEach(() => {
  vi.useRealTimers();
});

describe("PRO-642: Read Aloud (TTS) helpers & controller", () => {
  it("strips markdown and builds sentence-aligned local chunks with duration estimates", () => {
    const stripped = stripMarkdownForSpeech(
      "# Summary\n**Done!** Check [docs](https://example.com) and `pnpm test`.\n```ts\nconst x = 1;\n```",
    );
    expect(stripped).toBe("Summary Done! Check docs and pnpm test. Code block omitted.");

    const local = buildLocalSpeechChunks("First sentence here. Second sentence follows.", 1.0, 24);
    expect(local.chunks).toHaveLength(2);
    expect(local.chunks[0]!.startMs).toBe(0);
    expect(local.chunks[1]!.startMs).toBe(local.chunks[0]!.durationMs);
    expect(local.totalEstimatedDurationMs).toBeGreaterThan(0);
  });

  it("uses host voice.ttsSynthesize audio when available and tracks elapsed progress, pause, resume, and stop", async () => {
    vi.useFakeTimers();
    let audioDone: (() => void) | undefined;
    const audioPlayer: HostAudioPlayerAdapter = {
      playBase64: vi.fn(({ onDone }) => {
        audioDone = onDone;
      }),
      pause: vi.fn(),
      resume: vi.fn(),
      stop: vi.fn(),
    };
    const api: ReadAloudHostApi = {
      hasVoiceDuplex: vi.fn<ReadAloudHostApi["hasVoiceDuplex"]>(async () => true),
      voiceTtsSynthesize: vi.fn<ReadAloudHostApi["voiceTtsSynthesize"]>(async () => ({
        ok: true,
        value: {
          engine: "kokoro",
          fallbackMode: "host_audio",
          spokenText: "Build succeeded.",
          truncated: false,
          totalEstimatedDurationMs: 2000,
          chunks: [{ index: 0, text: "Build succeeded.", startMs: 0, durationMs: 2000 }],
          audioMime: "audio/wav",
          audioBase64: "UklGRg==",
          inlineLimitBytes: 524288,
        },
      })),
    };

    const controller = createReadAloudController({
      api,
      audioPlayer,
      speechAdapter: null,
      tickMs: 100,
    });

    const ok = await controller.play("msg-1", "Build succeeded.");
    expect(ok).toBe(true);
    expect(controller.getSnapshot()).toMatchObject({
      state: "playing",
      messageId: "msg-1",
      source: "host_audio",
      estimatedDurationMs: 2000,
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(controller.getSnapshot().elapsedMs).toBe(500);
    expect(controller.getSnapshot().progress).toBeCloseTo(0.25, 2);

    await controller.pause();
    expect(controller.getSnapshot().state).toBe("paused");
    expect(audioPlayer.pause).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(500);
    expect(controller.getSnapshot().elapsedMs).toBe(500); // frozen while paused

    await controller.resume();
    expect(controller.getSnapshot().state).toBe("playing");
    expect(audioPlayer.resume).toHaveBeenCalledTimes(1);

    audioDone?.();
    expect(controller.getSnapshot().state).toBe("idle");
    expect(controller.getSnapshot().messageId).toBeNull();
    await controller.destroy();
  });

  it("falls back seamlessly to on-device speech synthesis when host TTS is unavailable and advances chunks", async () => {
    const callbacks: SpeechSpeakOptions[] = [];
    const speechAdapter: DeviceSpeechAdapter = {
      speak: vi.fn((_text, opts) => {
        callbacks.push(opts ?? {});
      }),
      stop: vi.fn(),
    };
    const api: ReadAloudHostApi = {
      hasVoiceDuplex: vi.fn(async () => false),
      voiceTtsSynthesize: vi.fn(),
    };

    const controller = createReadAloudController({ api, speechAdapter });
    const started = await controller.play("msg-2", "First chunk. Second chunk.");
    expect(started).toBe(true);
    expect(api.voiceTtsSynthesize).not.toHaveBeenCalled();
    expect(controller.getSnapshot().source).toBe("local_device_tts");
    expect(speechAdapter.speak).toHaveBeenCalledTimes(1);

    // Pause without native pause stops utterance and resumes cleanly from current chunk
    await controller.pause();
    expect(controller.getSnapshot().state).toBe("paused");
    await controller.resume();
    expect(controller.getSnapshot().state).toBe("playing");
    expect(speechAdapter.speak).toHaveBeenCalledTimes(2);

    // Finishing the chunk ends playback cleanly
    callbacks[1]?.onDone?.();
    expect(controller.getSnapshot().state).toBe("idle");

    await controller.destroy();
  });
});
