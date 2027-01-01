import { useCallback, useSyncExternalStore } from "react";

/** Whether a media query holds now, for what cannot be said in a class. False where the page has no `matchMedia`, as in a test. */
export function useMediaQuery(query: string): boolean {
  const media = () => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(query) : null);
  const subscribe = useCallback((onChange: () => void) => {
    const list = media();
    if (!list?.addEventListener) return () => {};
    list.addEventListener("change", onChange);
    return () => list.removeEventListener("change", onChange);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `media` only reads the query
  }, [query]);
  return useSyncExternalStore(subscribe, () => media()?.matches ?? false, () => false);
}
