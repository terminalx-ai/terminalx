import { useSyncExternalStore } from "react";

/**
 * Read a prompt or answer aloud with the system voice (PRO-232, PRO-379).
 * One message speaks at a time: starting another stops the first, and the
 * button tracks idle, loading (until speech starts) and playing states.
 */
export type ReadAloudStatus = "idle" | "loading" | "playing";

export interface ReadAloudSnapshot {
  key: string;
  status: "loading" | "playing";
  startedAt: number | null;
  estimatedSeconds: number;
}

interface ActiveSpeech extends ReadAloudSnapshot {
  utterance: SpeechSynthesisUtterance;
}

let active: ActiveSpeech | null = null;
let snapshot: ReadAloudSnapshot | null = null;
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const notify = () => {
  snapshot = active
    ? { key: active.key, status: active.status, startedAt: active.startedAt, estimatedSeconds: active.estimatedSeconds }
    : null;
  for (const listener of [...listeners]) listener();
};

function synth(): SpeechSynthesis | null {
  return typeof window !== "undefined" && "speechSynthesis" in window && typeof SpeechSynthesisUtterance !== "undefined"
    ? window.speechSynthesis
    : null;
}

export function canReadAloud(): boolean {
  return !!synth();
}

/** Markdown as it would be said: code blocks named rather than spelled out, marks and link targets dropped. */
export function speakable(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?(```|$)/g, " (code block) ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/(\*\*|__|\*|_|~~)(?=\S)([^*_~]+?)\1/g, "$2")
    .replace(/^\s*\|?\s*:?-{3,}.*$/gm, "")
    .replace(/\|/g, ", ")
    .replace(/[ \t]+/g, " ")
    .trim();
}

/** Estimate spoken duration in seconds at ~150 words per minute. */
export function estimateSpeechSeconds(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return words ? Math.max(1, Math.round((words / 150) * 60)) : 0;
}

/** Format elapsed or estimated speech time as m:ss (e.g. "0:21", "1:04"). */
export function formatSpeechTime(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function stopReading() {
  const wasActive = active !== null;
  active = null;
  synth()?.cancel();
  if (wasActive) notify();
}

export function readAloud(key: string, markdown: string) {
  const voice = synth();
  if (!voice) return;
  const plain = speakable(markdown);
  if (!plain) {
    stopReading();
    return;
  }
  active = null;
  voice.cancel();
  const utterance = new SpeechSynthesisUtterance(plain);
  const markPlaying = () => {
    if (active?.utterance === utterance && active.status !== "playing") {
      active = { ...active, status: "playing", startedAt: Date.now() };
      notify();
    }
  };
  const done = () => {
    if (active?.utterance === utterance) {
      active = null;
      notify();
    }
  };
  utterance.onstart = markPlaying;
  utterance.onboundary = markPlaying;
  utterance.onend = done;
  utterance.onerror = done;
  active = {
    key,
    utterance,
    status: "loading",
    startedAt: null,
    estimatedSeconds: estimateSpeechSeconds(plain),
  };
  notify();
  voice.speak(utterance);
}

/** Status of reading aloud for a specific message key. */
export function useReadingAloudStatus(key: string): ReadAloudStatus {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => (snapshot?.key === key ? snapshot.status : "idle"),
    () => "idle",
  );
}

/** Whether the message under `key` is currently loading or being read aloud. */
export function useReadingAloud(key: string): boolean {
  return useReadingAloudStatus(key) !== "idle";
}

/** The active read-aloud session across the app, or null when idle. */
export function useReadAloudState(): ReadAloudSnapshot | null {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => snapshot,
    () => null,
  );
}
