import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Where a control is, when that depends on what else is on the page. It does not move while a finger is on the page:
 * nobody presses what just came under their thumb. Back to `false` it goes only after `lingerMs`, when what it made
 * room for is gone from the screen as well. `touches` goes on the view that holds the control and what is beside it.
 */
export function useHeldPlace(wanted: boolean, lingerMs: number) {
  const [placed, setPlaced] = useState(wanted);
  const [down, setDown] = useState(false);
  const fingers = useRef(0);
  const count = useCallback((left: number) => { fingers.current = left; setDown(left > 0); }, []);
  useEffect(() => {
    if (down || placed === wanted) return;
    // In a turn of its own also when there is nothing to wait for: the press that just ended is taken first.
    const timer = setTimeout(() => { if (fingers.current === 0) setPlaced(wanted); }, wanted ? 0 : lingerMs);
    return () => clearTimeout(timer);
  }, [down, lingerMs, placed, wanted]);
  return {
    placed,
    touches: {
      onTouchStart: useCallback((event: { nativeEvent: { touches: ArrayLike<unknown> } }) => count(event.nativeEvent.touches.length), [count]),
      onTouchEnd: useCallback((event: { nativeEvent: { touches: ArrayLike<unknown> } }) => count(event.nativeEvent.touches.length), [count]),
      onTouchCancel: useCallback((event: { nativeEvent: { touches: ArrayLike<unknown> } }) => count(event.nativeEvent.touches.length), [count]),
    },
  };
}
