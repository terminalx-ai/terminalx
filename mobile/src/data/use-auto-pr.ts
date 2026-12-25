import { useCallback, useEffect, useRef, useState } from "react";
import type { AutoPrChoice, AutoPrView, HostApi } from "./host-api";

/**
 * Auto PR of one session, as its Mac has it. The Mac keeps the choice with
 * the session, so what is switched here is switched there too. Read again
 * when the connection or `turn` (the tab's status) changes, and by `refresh`.
 */
export function useAutoPr(api: HostApi, sessionId: string, enabled: boolean, turn: string | undefined) {
  const [view, setView] = useState<AutoPrView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);

  const refresh = useCallback(() => {
    const mine = ++latest.current;
    // Not reached: what is shown stays, and the next change reads it again.
    void api.autoPr(sessionId).then((read) => { if (mine === latest.current) setView(read); }, () => undefined);
  }, [api, sessionId]);

  useEffect(() => {
    if (enabled) refresh();
  }, [enabled, refresh, turn]);

  const choose = useCallback(async (set: AutoPrChoice) => {
    const mine = ++latest.current;
    setBusy(true);
    setError(null);
    // Drawn at once; the Mac's answer, or the read after a failure, has the last word.
    setView((shown) => shown && { ...shown, ...set });
    try {
      const answer = await api.setAutoPr(sessionId, set);
      if (mine === latest.current) setView(answer);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "This could not be changed.");
      refresh();
    } finally {
      setBusy(false);
    }
  }, [api, refresh, sessionId]);

  return { view: enabled ? view : null, busy, error, choose, refresh };
}
