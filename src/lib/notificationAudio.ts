/**
 * Coalesced Web Audio chime playback (PRO-607).
 *
 * Adapted from t3code's `playingUntil` per-slot coalescing (MIT) combined with
 * TerminalX's oscillator lifecycle (releasing the AudioContext once all notes end).
 *
 * Coalescing is tracked per sound slot (e.g. `"done"`, `"waiting"`, `"failed"`):
 * rapid duplicate bursts of the same chime coalesce while that slot is already
 * playing, whereas distinct alert kinds (e.g. `"failed"` followed by `"done"`)
 * keep independent slots and both play cleanly.
 *
 * Callers inspect the boolean return value (or `wasPlayed`) to pass `silent: true`
 * to native OS notifications whenever the in-app Web Audio chime plays, avoiding
 * double-dinging.
 */

import type { ToneNote } from "@/lib/completionSounds";

interface ActiveAudio {
  ctx: AudioContext;
  pending: number;
}

let audio: ActiveAudio | null = null;
/** End time on the AudioContext clock for each active slot so same-slot bursts coalesce. */
const playingUntil = new Map<string, number>();

function closeAudio(current: ActiveAudio): void {
  if (audio !== current) return;
  // Detach immediately: a chime arriving while close() settles needs a new context.
  audio = null;
  playingUntil.clear();
  void current.ctx.close().catch(() => {});
}

function recipeDurationSeconds(notes: readonly ToneNote[]): number {
  let maxEnd = 0;
  for (const note of notes) {
    const end = note.at + note.len;
    if (end > maxEnd) maxEnd = end;
  }
  return maxEnd;
}

export interface CoalescedChimeOptions {
  /** Override minimum coalescing window in seconds (defaults to recipe duration). */
  coalesceWindowSec?: number;
  /** Bypass coalescing (e.g. explicit Settings -> Test button clicks). */
  force?: boolean;
}

/**
 * Play a synthesised tone recipe through Web Audio, coalescing rapid bursts on
 * the same `slot`.
 *
 * Returns `true` when audio is playing (either freshly scheduled or coalesced
 * into an already-playing chime in the same slot), or `false` when playback
 * failed or `notes` is empty. Callers use `true` to set `silent: true` on the
 * accompanying OS notification.
 */
export function playCoalescedTone(
  slot: string,
  notes: readonly ToneNote[],
  gain = 0.06,
  options?: CoalescedChimeOptions,
): boolean {
  if (notes.length === 0) return false;
  let current: ActiveAudio | null = null;
  try {
    current = audio ??= { ctx: new AudioContext(), pending: 0 };
    const { ctx } = current;
    const playing = current;
    const t0 = ctx.currentTime;

    if (!options?.force) {
      const busyUntil = playingUntil.get(slot);
      if (busyUntil !== undefined && t0 < busyUntil && playing.pending > 0) {
        // Same-slot chime is already sounding: coalesce instead of double-playing.
        return true;
      }
    }

    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => closeAudio(playing));
    }

    for (const n of notes) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = n.type ?? "sine";
      o.frequency.value = n.f;
      const peak = n.gain ?? gain;
      g.gain.setValueAtTime(0, t0 + n.at);
      g.gain.linearRampToValueAtTime(peak, t0 + n.at + 0.01);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + n.at + n.len);
      o.connect(g).connect(ctx.destination);
      // Count all scheduled notes, including overlapping chimes and their tails.
      playing.pending++;
      o.onended = () => {
        o.disconnect();
        g.disconnect();
        if (--playing.pending === 0) closeAudio(playing);
      };
      o.start(t0 + n.at);
      o.stop(t0 + n.at + n.len + 0.05);
    }

    const duration = options?.coalesceWindowSec ?? recipeDurationSeconds(notes);
    playingUntil.set(slot, t0 + duration);
    return true;
  } catch {
    if (current) closeAudio(current);
    /* no audio device */
    return false;
  }
}

/** Reset internal audio state (for unit tests). */
export function resetNotificationAudioForTest(): void {
  audio = null;
  playingUntil.clear();
}
