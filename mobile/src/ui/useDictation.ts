import { useEffect, useRef, useState } from "react";
import { Platform } from "react-native";
import { ExpoSpeechRecognitionModule, useSpeechRecognitionEvent } from "expo-speech-recognition";

/** How many of the last loudness readings the waveform draws, newest last. */
export const WAVE_LENGTH = 32;
const quiet = () => Array<number>(WAVE_LENGTH).fill(0);

/** Errors that mean only that nothing more was heard, or that the reader stopped it. */
const QUIET = new Set(["aborted", "no-speech", "speech-timeout"]);

export interface UseDictationOptions {
  /** Optional listener receiving normalized `[0, 1]` mic loudness readings (e.g. for two-way voice barge-in). */
  onVolumeLevel?: (level: number) => void;
}

/**
 * Whether the phone can dictate. An Android phone may have no speech recognition service at all (none
 * installed, or turned off), where the Mic would only ever fail: it is not offered there. iOS always has one.
 */
export function recognitionAvailable(os: string = Platform.OS): boolean {
  if (os !== "android") return true;
  try { return ExpoSpeechRecognitionModule.isRecognitionAvailable(); } catch { return false; }
}

/**
 * Speaking into the composer: the system's own speech recognition, in the
 * phone's language, with words arriving as they are said. `onText` is given
 * all that was said since `start`, to set after what was already typed.
 */
export function useDictation(onText: (said: string) => void, options?: UseDictationOptions) {
  const [available] = useState(() => recognitionAvailable());
  const [listening, setListening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // How loud the voice has been, 0 to 1, a reading every 80 ms: what the waveform draws.
  const [levels, setLevels] = useState<number[]>(quiet);
  const deliver = useRef(onText);
  useEffect(() => { deliver.current = onText; });
  const volumeObserver = useRef(options?.onVolumeLevel);
  useEffect(() => { volumeObserver.current = options?.onVolumeLevel; });
  // What was said and settled so far: iOS may settle a long dictation a sentence at a time, each result only the newest.
  const settled = useRef("");
  // Cancelled or sent, a result still on its way is not wanted.
  const heard = useRef(false);
  useSpeechRecognitionEvent("result", (event) => {
    const said = event.results[0]?.transcript?.trim();
    if (!said || !heard.current) return;
    const whole = settled.current && !said.startsWith(settled.current) ? `${settled.current} ${said}` : said;
    if (event.isFinal) settled.current = whole;
    deliver.current(whole);
  });
  useSpeechRecognitionEvent("volumechange", (event) => {
    const level = Math.max(0, Math.min(1, event.value / 10));
    setLevels((current) => [...current.slice(1), level]);
    volumeObserver.current?.(level);
  });
  useSpeechRecognitionEvent("end", () => { setListening(false); setLevels(quiet()); });
  useSpeechRecognitionEvent("error", (event) => {
    // Ignore foreign native module `"error"` events (e.g. older `TxWebSocket`
    // builds emitting `{ id, message }` without a speech-recognition `error`
    // code) that can collide on the shared event name.
    if (!event || typeof event.error !== "string" || !event.error.trim()) return;
    setListening(false);
    if (!QUIET.has(event.error)) setError(event.message || "Dictation stopped.");
  });
  // Leaving the conversation stops listening.
  useEffect(() => () => { try { ExpoSpeechRecognitionModule.abort(); } catch { /* not listening */ } }, []);

  const start = async () => {
    setError(null);
    const permission = await ExpoSpeechRecognitionModule.requestPermissionsAsync();
    if (!permission.granted) return setError("Allow the microphone and speech recognition for TerminalX in Settings to dictate.");
    setLevels(quiet());
    settled.current = "";
    heard.current = true;
    ExpoSpeechRecognitionModule.start({ lang: Intl.DateTimeFormat().resolvedOptions().locale, interimResults: true, continuous: true, addsPunctuation: true, volumeChangeEventOptions: { enabled: true, intervalMillis: 80 } });
    setListening(true);
  };
  /** Stops listening and keeps what was said. */
  const stop = () => { ExpoSpeechRecognitionModule.stop(); setListening(false); };
  /** Stops listening and hears nothing more: for a cancel (the caller puts back what was typed before) or a send. */
  const cancel = () => { heard.current = false; ExpoSpeechRecognitionModule.abort(); setListening(false); setLevels(quiet()); };
  return { available, listening, levels, error, start, stop, cancel, clearError: () => setError(null) };
}
