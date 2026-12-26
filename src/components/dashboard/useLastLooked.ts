import { useEffect, useState } from "react";

const KEY = "terminalx.overview.lookedAt.v1";

/**
 * When the reader last had the Overview open, ms; null for never. Kept as they
 * leave it and not as they come, or everything would be old at once.
 */
export function useLastLooked(): number | null {
  const [at] = useState(() => {
    try {
      return Number(localStorage.getItem(KEY)) || null;
    } catch {
      return null;
    }
  });
  useEffect(() => {
    const leave = () => { try { localStorage.setItem(KEY, String(Date.now())); } catch { /* nothing is marked new then */ } };
    window.addEventListener("pagehide", leave);
    return () => {
      window.removeEventListener("pagehide", leave);
      leave();
    };
  }, []);
  return at;
}
