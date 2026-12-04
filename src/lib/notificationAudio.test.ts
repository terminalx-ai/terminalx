import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { playCoalescedTone, resetNotificationAudioForTest } from "./notificationAudio";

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
  currentTime = 10;
  destination = {};
  oscillators: FakeOscillator[] = [];
  resume = vi.fn(async () => { this.state = "running"; });
  close = vi.fn(async () => { this.state = "closed"; });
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
      gain: {
        setValueAtTime: vi.fn(),
        linearRampToValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
      disconnect: vi.fn(),
    };
  }
}

beforeEach(() => {
  resetNotificationAudioForTest();
  FakeAudioContext.instances = [];
  vi.stubGlobal("AudioContext", FakeAudioContext);
});

afterEach(() => {
  resetNotificationAudioForTest();
  vi.unstubAllGlobals();
});

describe("Web Audio coalesced chime playback", () => {
  const doneNotes = [
    { f: 1046.5, at: 0, len: 0.18 },
    { f: 1318.5, at: 0.12, len: 0.28 },
  ];
  const waitingNotes = [{ f: 880, at: 0, len: 0.16 }];

  it("coalesces rapid bursts in the same slot while returning true so OS notifications stay silent", () => {
    expect(playCoalescedTone("done", doneNotes)).toBe(true);
    const ctx = FakeAudioContext.instances[0];
    expect(ctx.oscillators).toHaveLength(2);

    // Second burst arrives 0.1s later (within 0.40s recipe duration): coalesced!
    ctx.currentTime = 10.1;
    expect(playCoalescedTone("done", doneNotes)).toBe(true);
    expect(ctx.oscillators).toHaveLength(2);

    // Once past the active playback window, a new chime schedules normally.
    ctx.currentTime = 10.45;
    expect(playCoalescedTone("done", doneNotes)).toBe(true);
    expect(ctx.oscillators).toHaveLength(4);
  });

  it("keeps distinct alert kinds in separate slots so waiting/failed alerts are not swallowed by done", () => {
    expect(playCoalescedTone("done", doneNotes)).toBe(true);
    expect(playCoalescedTone("waiting", waitingNotes)).toBe(true);
    expect(FakeAudioContext.instances[0].oscillators).toHaveLength(3);
  });

  it("allows force=true to bypass coalescing for manual Settings -> Test clicks", () => {
    expect(playCoalescedTone("done", doneNotes)).toBe(true);
    expect(playCoalescedTone("done", doneNotes, 0.06, { force: true })).toBe(true);
    expect(FakeAudioContext.instances[0].oscillators).toHaveLength(4);
  });

  it("returns false cleanly when no notes are provided or AudioContext throws", () => {
    expect(playCoalescedTone("done", [])).toBe(false);
    vi.stubGlobal("AudioContext", vi.fn(function () { throw new Error("No audio device"); }));
    expect(playCoalescedTone("done", doneNotes)).toBe(false);
  });
});
