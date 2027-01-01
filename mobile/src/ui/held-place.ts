import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Where a control is, when that depends on what else is on the page. It does not move while a finger is on the page:
 * nobody presses what just came under their thumb. Back to `false` it goes only after `lingerMs`, when what it made
 * room for is gone from the screen as well. `touches` goes on the view that holds the control and what is beside it.
 */
export function useHeldPlace(wanted: boolean, lingerMs: number) {
  const [placed, setPlaced] = useState(wanted);
  // Not state: every touch, and so the start of every scroll, would draw the whole page again.
  const fingers = useRef(0);
  const settle = useRef<() => void>(() => {});
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    settle.current = () => {
      clearTimeout(timer);
      if (fingers.current > 0 || placed === wanted) return;
      // In a turn of its own also when there is nothing to wait for: the press that just ended is taken first.
      timer = setTimeout(() => setPlaced(wanted), wanted ? 0 : lingerMs);
    };
    settle.current();
    return () => clearTimeout(timer);
  }, [lingerMs, placed, wanted]);
  const count = useCallback((left: number) => { fingers.current = left; settle.current(); }, []);
  return {
    placed,
    touches: {
      onTouchStart: useCallback((event: { nativeEvent: { touches: ArrayLike<unknown> } }) => count(event.nativeEvent.touches.length), [count]),
      onTouchEnd: useCallback((event: { nativeEvent: { touches: ArrayLike<unknown> } }) => count(event.nativeEvent.touches.length), [count]),
      onTouchCancel: useCallback((event: { nativeEvent: { touches: ArrayLike<unknown> } }) => count(event.nativeEvent.touches.length), [count]),
    },
  };
}
