import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { DictationContext } from "./dictationContext";
import { isTranscriptionInputSaving } from "./transcriptionInput";
import { applyFinal, applyPartial, EMPTY_BUFFER, spokenText, rawSpokenText, type DictationBuffer, type DictationPart } from "./dictationText";

/**
 * Dictation into the composer. The Rust side owns the microphone and Apple's
 * on-device recogniser; this store mirrors its state and carries the text to
 * whichever composer is listening. One dictation at a time.
 *
 * The store folds the recogniser's results together itself and publishes the
 * whole of what has been heard, not the newest piece of it. A composer can
 * then rebuild its draft from scratch on every change, so a render that is
 * dropped, coalesced, or arrives late costs a moment rather than a phrase.
 */
export type DictationPhase = "idle" | "starting" | "listening" | "finishing";

export interface DictationState {
  phase: DictationPhase;
  /**
   * Everything recognised in this dictation so far, as one string. It survives
   * the end of the dictation and is cleared when the next one starts, so a
   * final result that lands in the same tick as the stop is never missed.
   */
  text: string;
  /** Raw stream paired with text, for ownership after a user edit. */
  raw?: string;
  /** Known utterance boundaries for edit ownership, including settled parts. */
  parts?: readonly DictationPart[];
  /** Which dictation this is. A composer follows only the one it started. */
  session: number;
  /** Which composer (tab id) the text belongs to. */
  target: string | null;
  error: string | null;
  /** The privacy pane that can resolve the current permission error. */
  settings: "microphone" | "speechRecognition" | null;
  available: boolean | null;
  /** Human name of the engine dictation will use, for the mic tooltip. */
  engine: string;
  /**
   * Whether words appear while the reader speaks. False for a local model
   * that cannot stream (or whose stream would not start): its words all
   * arrive when the reader stops, and the listening row says so.
   */
  live: boolean;
}

let state: DictationState = { phase: "idle", text: "", session: 0, target: null, error: null, settings: null, available: null, engine: "Apple", live: true };
/** The segments behind `state.text`; see `./dictationText`. */
let buffer: DictationBuffer = EMPTY_BUFFER;
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
function set(patch: Partial<DictationState>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function useDictation(): DictationState {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => state,
    () => state,
  );
}

interface DictationEvent {
  kind: "partial" | "final" | "error" | "stopped" | "listening" | "transcribing";
  text?: string;
  raw?: string;
  message?: string;
  settings?: "microphone" | "speechRecognition";
  /** Stable identity derived from Apple's transcription segment timestamps; 0 throughout a local model's dictation. */
  segment?: number;
  /** On `listening`: whether words will appear while the reader speaks. */
  live?: boolean;
}

/**
 * Every event, into the app log. Dictation goes wrong in the field — a
 * recogniser that stops sending, a segment that arrives in a shape nobody
 * expected — so the reader's log has to show what the webview was actually
 * handed, next to what Rust says it emitted.
 */
function trace(e: DictationEvent) {
  const text = e.text ?? "";
  const segment = e.segment == null ? "" : ` segment=${e.segment}`;
  const detail = e.kind === "error" ? ` ${e.message ?? ""}` : e.kind === "listening" ? ` live=${e.live !== false}` : `${segment} len=${text.length}`;
  void invoke("frontend_log", { level: "debug", message: `dictation ${e.kind}${detail}` }).catch(() => {});
}

/** The start in flight: the microphone is open (or the start has failed) once it settles. */
let opening: Promise<void> | null = null;
/** A stop was asked for and has not finished. */
let stopping = false;
/** True once a structured error event arrived for the current session so `invoke` rejection does not clobber it. */
let sessionErrored = false;
let subscribed = false;
let previousPartialAt: number | null = null;

function formatError(error: unknown): string {
  if (error instanceof Error) return error.message || String(error);
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message: unknown }).message;
    if (typeof message === "string" && message.trim()) return message;
  }
  return String(error);
}

async function subscribe() {
  if (subscribed) return;
  subscribed = true;
  try {
    await listen<DictationEvent>("dictation", (e) => {
      const p = e.payload;
      trace(p);
      switch (p.kind) {
        case "listening":
          // A stop asked for while the microphone was still opening stays a
          // stop. A second one can come mid-dictation, when a local model's
          // stream broke and its words now wait for the end.
          set({ phase: stopping ? "finishing" : "listening", error: null, settings: null, live: p.live !== false });
          break;
        case "transcribing":
          set({ phase: "finishing" });
          break;
        case "partial":
          {
            const now = performance.now();
            const sincePreviousMs = previousPartialAt == null ? undefined : now - previousPartialAt;
            buffer = applyPartial(buffer, p.text ?? "", { segment: p.segment, raw: p.raw, sincePreviousMs });
            previousPartialAt = now;
          }
          set({ text: spokenText(buffer), raw: buffer.rawCommitted == null ? undefined : rawSpokenText(buffer), parts: buffer.parts });
          break;
        case "final":
          buffer = applyFinal(buffer, p.text ?? "", { segment: p.segment, raw: p.raw });
          previousPartialAt = null;
          set({ text: spokenText(buffer), raw: buffer.rawCommitted == null ? undefined : rawSpokenText(buffer), parts: buffer.parts });
          break;
        case "error":
          previousPartialAt = null;
          stopping = false;
          sessionErrored = true;
          set({ phase: "idle", error: p.message ?? "Dictation failed.", settings: p.settings ?? null, target: null });
          break;
        case "stopped":
          previousPartialAt = null;
          stopping = false;
          set({ phase: "idle", target: null });
          break;
      }
    });
  } catch {
    subscribed = false;
    /* outside a webview */
  }
}

export async function dictationAvailable(): Promise<boolean> {
  if (state.available != null) return state.available;
  try {
    const ok = await invoke<boolean>("dictation_available");
    set({ available: ok });
    void refreshDictationEngine();
    return ok;
  } catch {
    set({ available: false });
    return false;
  }
}

/** Re-read which engine is selected; the settings tab calls this after a change. */
export async function refreshDictationEngine() {
  try {
    const [settings, models] = await Promise.all([
      invoke<{ model: string }>("transcription_preferences"),
      invoke<{ id: string; name: string; installed: boolean }[]>("transcription_models"),
    ]);
    const m = models.find((x) => x.id === settings.model);
    set({ engine: m && m.installed ? m.name : "Apple" });
  } catch {
    /* outside a webview */
  }
}

/**
 * Start listening for `target`. The session number comes back at once — before
 * anything can be recognised — so the composer that asked for the dictation can
 * tell its own text from a later one's. `null` if dictation is already going
 * or the next recording's input preference is still being saved.
 */
export function startDictation(target: string, personalization?: DictationContext): number | null {
  if (state.phase !== "idle" || isTranscriptionInputSaving()) return null;
  // Track identities from the first result, even before optional raw metadata.
  buffer = { ...EMPTY_BUFFER, parts: [] };
  previousPartialAt = null;
  stopping = false;
  sessionErrored = false;
  const session = state.session + 1;
  set({ phase: "starting", text: "", raw: undefined, parts: undefined, session, target, error: null, settings: null, live: true });
  opening = (async () => {
    // The listener is in place before the microphone is, so no result can
    // arrive before there is somewhere for it to go.
    await subscribe();
    if (state.session !== session) return;
    try {
      await invoke("dictation_start", { personalization: personalization ?? { target } });
    } catch (e) {
      if (state.session !== session) return;
      stopping = false;
      if (sessionErrored) {
        set({ phase: "idle", target: null });
      } else {
        set({ phase: "idle", target: null, error: formatError(e) });
      }
    }
  })();
  return session;
}

/** Stop listening; the last utterance is committed when the recogniser finishes it. */
export async function stopDictation() {
  if (state.phase === "idle") return;
  stopping = true;
  set({ phase: "finishing" });
  // A key held to talk can be released before the microphone is open. The stop
  // waits for the start it follows: sent sooner it would find nothing to stop,
  // and the microphone would then open and stay open.
  await opening;
  if ((state.phase as DictationPhase) === "idle") return;
  try {
    await invoke("dictation_stop");
  } catch (e) {
    stopping = false;
    set({ phase: "idle", target: null, error: formatError(e) });
  }
}

export function clearDictationError() {
  set({ error: null, settings: null });
}

if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
