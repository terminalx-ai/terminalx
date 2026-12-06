/**
 * Shared hover/focus pause hook for the bottom-right toast deck.
 * While the user hovers or focuses inside the stacked toasts, auto-dismiss
 * timers pause so notifications stay readable, and resume with their remaining
 * duration once the user leaves the deck.
 */
let hovered = false;
const listeners = new Set<(paused: boolean) => void>();

export function isToastsHovered(): boolean {
  return hovered;
}

export function setToastsHovered(next: boolean): void {
  if (hovered === next) return;
  hovered = next;
  for (const listener of [...listeners]) listener(hovered);
}

export function subscribeToastsHovered(listener: (paused: boolean) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

interface TimerEntry {
  timer: ReturnType<typeof setTimeout> | null;
  deadline: number;
  remaining: number;
  onExpire: () => void;
}

/** Keyed timeout map that automatically pauses while `isToastsHovered()` is true. */
export class PausableTimerMap<K> {
  private readonly entries = new Map<K, TimerEntry>();

  constructor() {
    subscribeToastsHovered((paused) => {
      if (paused) this.pauseAll();
      else this.resumeAll();
    });
  }

  schedule(key: K, durationMs: number, onExpire: () => void): void {
    this.clear(key);
    if (hovered) {
      this.entries.set(key, { timer: null, deadline: 0, remaining: durationMs, onExpire });
      return;
    }
    const entry: TimerEntry = {
      timer: null,
      deadline: Date.now() + durationMs,
      remaining: durationMs,
      onExpire,
    };
    entry.timer = setTimeout(() => {
      if (this.entries.get(key) !== entry) return;
      this.entries.delete(key);
      onExpire();
    }, durationMs);
    this.entries.set(key, entry);
  }

  clear(key: K): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    this.entries.delete(key);
  }

  clearAll(): void {
    for (const entry of this.entries.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer);
    }
    this.entries.clear();
  }

  keys(): IterableIterator<K> {
    return this.entries.keys();
  }

  private pauseAll(): void {
    const now = Date.now();
    for (const entry of this.entries.values()) {
      if (entry.timer === null) continue;
      clearTimeout(entry.timer);
      entry.timer = null;
      entry.remaining = Math.max(0, entry.deadline - now);
    }
  }

  private resumeAll(): void {
    const now = Date.now();
    for (const [key, entry] of [...this.entries.entries()]) {
      if (entry.timer !== null) continue;
      const delay = Math.max(0, entry.remaining);
      entry.deadline = now + delay;
      entry.timer = setTimeout(() => {
        if (this.entries.get(key) !== entry) return;
        this.entries.delete(key);
        entry.onExpire();
      }, delay);
    }
  }
}
