import { useCallback, useEffect, useRef, useState } from "react";
import type { AutoPrChoice, AutoPrView, HostApi } from "./host-api";

/** The Mac tells of every change to any session: what it says of this one is read once they pause. */
const CHANGED_WAIT_MS = 400;

/**
 * Auto PR of one session, as its Mac has it. The Mac keeps the choice with
 * the session, so what is switched here is switched there too. Read again
 * when the connection or `turn` (the tab's status) changes, when the Mac says
 * that a session changed, and by `refresh`. Without a connection the last
 * answer stands, as the controls beside it do; a change then waits for the Mac.
 */
export function useAutoPr(api: HostApi, sessionId: string, connected: boolean, turn: string | undefined) {
  const [read, setRead] = useState<{ of: string; view: AutoPrView | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const saving = useRef(0);

  const refresh = useCallback(() => {
    // The answer to a change being saved says it all, and an older read would undo it on screen.
    if (saving.current) return;
    const mine = ++latest.current;
    // Not reached: what is shown stays, and the next change reads it again.
    void api.autoPr(sessionId).then((view) => { if (mine === latest.current) setRead({ of: sessionId, view }); }, () => undefined);
  }, [api, sessionId]);

  useEffect(() => {
    if (connected) refresh();
  }, [connected, refresh, turn]);

  useEffect(() => {
    if (!connected) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = api.onSessionsChanged(() => { timer ??= setTimeout(() => { timer = undefined; refresh(); }, CHANGED_WAIT_MS); });
    return () => { stop(); clearTimeout(timer); };
  }, [api, connected, refresh]);

  const choose = useCallback(async (set: AutoPrChoice) => {
    const mine = ++latest.current;
    saving.current += 1;
    setBusy(true);
    setError(null);
    // Drawn at once; the Mac's answer, or the read after a failure, has the last word.
    setRead((shown) => shown?.view ? { ...shown, view: { ...shown.view, ...set } } : shown);
    let failed = false;
    try {
      const view = await api.setAutoPr(sessionId, set);
      if (mine === latest.current) setRead({ of: sessionId, view });
    } catch (cause) {
      failed = true;
      setError(cause instanceof Error ? cause.message : "This could not be changed.");
    } finally {
      saving.current -= 1;
      setBusy(false);
    }
    if (failed) refresh();
  }, [api, refresh, sessionId]);

  return { view: read?.of === sessionId ? read.view : null, busy, error, choose, refresh };
}
