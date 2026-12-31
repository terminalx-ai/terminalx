import { lazyView } from "@/lib/lazyView";

/** The views a chat opens with, as the app shows them. Loaded ahead, they are drawn in the pass that asks for them. */
export const SessionView = lazyView(() => import("@/components/session/SessionView").then((module) => ({ default: module.SessionView })));
export const RightPanel = lazyView(() => import("@/components/layout/RightPanel").then((module) => ({ default: module.RightPanel })));
export const NewSessionDialog = lazyView(() => import("@/components/session/NewSessionDialog").then((module) => ({ default: module.NewSessionDialog })));

let started = false;
let preloadPromise: Promise<void> | null = null;
let cancelScheduled: (() => void) | null = null;

/**
 * Eagerly warm the dynamic chunks required to transition from Home / New Session
 * to an active Chat session so first navigation has 0ms dynamic-import stall.
 */
export function preloadChatChunksNow(): Promise<void> {
  if (preloadPromise) return preloadPromise;
  started = true;
  if (cancelScheduled) {
    cancelScheduled();
    cancelScheduled = null;
  }
  preloadPromise = Promise.allSettled([
    SessionView.preload(),
    import("@/components/chat/TurnBlock"),
    RightPanel.preload(),
    NewSessionDialog.preload(),
  ]).then(() => undefined);
  return preloadPromise;
}

/**
 * Schedule chunk preloading promptly after the first paint on Home / New Session
 * so cold first-chat submission hits already-warm chunks without competing with
 * initial frame paint. Safe to call repeatedly; deduplicated once per window.
 */
export function preloadChatChunks(): void {
  if (started || cancelScheduled) return;
  if (typeof window === "undefined") {
    void preloadChatChunksNow();
    return;
  }
  let timeoutId: number | null = null;
  let frameId: number | null = null;
  let secondFrameId: number | null = null;
  const run = () => {
    cancelScheduled = null;
    void preloadChatChunksNow();
  };
  // Wait for two animation frames (after initial paint commits) plus a short
  // settle delay so warming heavy chat chunks never contends with cold-boot
  // first paint, while still finishing well under 500ms (and immediately on
  // composer focus via `preloadChatChunksNow()`).
  if (typeof window.requestAnimationFrame === "function") {
    frameId = window.requestAnimationFrame(() => {
      frameId = null;
      secondFrameId = window.requestAnimationFrame(() => {
        secondFrameId = null;
        timeoutId = window.setTimeout(run, 180);
      });
    });
  } else {
    timeoutId = window.setTimeout(run, 180);
  }
  cancelScheduled = () => {
    if (frameId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(frameId);
      frameId = null;
    }
    if (secondFrameId !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(secondFrameId);
      secondFrameId = null;
    }
    if (timeoutId !== null) {
      window.clearTimeout(timeoutId);
      timeoutId = null;
    }
  };
}

export function areChatChunksPreloaded(): boolean {
  return started;
}

/** Tests only. */
export function resetChunkPreloadForTests(): void {
  if (cancelScheduled) {
    cancelScheduled();
    cancelScheduled = null;
  }
  started = false;
  preloadPromise = null;
}
