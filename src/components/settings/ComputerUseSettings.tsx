import { RegisteredSetting, RowDetail } from "./settingsRegistry";
import { useCallback, useEffect, useRef, useState } from "react";
import { Check } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { api, errorMessage, type ComputerPermissionId, type ComputerPermissionStatus } from "@/lib/api";
import { onAppResume } from "@/lib/appResume";

const COMPUTER_PERMISSIONS: { id: ComputerPermissionId; label: string; description: string }[] = [
  {
    id: "accessibility",
    label: "Accessibility",
    description: "To read windows, and to press, type and scroll in them.",
  },
  {
    id: "screenshots",
    label: "Screen Recording",
    description: "To see the window they work in.",
  },
];

/**
 * Computer use permissions belong to the bundled "TerminalX Computer Use Helper"
 * helper app, not to TerminalX itself, so an agent shell needs no grants of
 * its own. Each Allow button opens the macOS prompt through that helper; the
 * status re-polls while a prompt is open so the row flips without a restart.
 */
export function ComputerUseRows() {
  const [status, setStatus] = useState<ComputerPermissionStatus | null>(null);
  const [preconditions, setPreconditions] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<ComputerPermissionId | "reset" | null>(null);
  const [polling, setPolling] = useState(false);
  const mountedRef = useRef(true);
  const inFlightRef = useRef<Promise<ComputerPermissionStatus | null> | null>(null);
  const platformRef = useRef<ComputerPermissionStatus["platform"] | null>(null);
  const resumeHandlerRef = useRef<(() => void) | null>(null);
  const refresh = useCallback((): Promise<ComputerPermissionStatus | null> => {
    if (inFlightRef.current) return inFlightRef.current;
    const run = (async () => {
      try {
        const next = await api.computerPermissionStatus();
        platformRef.current = next.platform;
        if (next.platform !== "macos") {
          const setup = await api.computerOpenPermission(null);
          if (mountedRef.current) setPreconditions(setup.nextStep?.split("\n") ?? []);
        }
        if (mountedRef.current) {
          setStatus(next);
          setError(null);
          if (next.permissions.every((p) => p.status === "granted")) setPolling(false);
        }
        return next;
      } catch (e) {
        if (mountedRef.current) setError(errorMessage(e));
        return null;
      } finally {
        inFlightRef.current = null;
      }
    })();
    inFlightRef.current = run;
    return run;
  }, []);
  useEffect(() => {
    mountedRef.current = true;
    void refresh();
    const stopResume = onAppResume(() => {
      if (resumeHandlerRef.current) {
        resumeHandlerRef.current();
      } else if (platformRef.current === "macos") {
        void refresh();
      }
    });
    return () => {
      mountedRef.current = false;
      stopResume();
    };
  }, [refresh]);
  useEffect(() => {
    if (!polling) return;
    let cancelled = false;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (cancelled) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        void pollOnce();
      }, 2000);
    };
    const pollOnce = async () => {
      clearTimeout(timer);
      timer = undefined;
      const next = await refresh();
      if (cancelled) return;
      const done = next?.permissions.every((p) => p.status === "granted") ?? false;
      if (done || Date.now() - started > 5 * 60_000) {
        setPolling(false);
        return;
      }
      schedule();
    };
    resumeHandlerRef.current = () => {
      if (!cancelled) void pollOnce();
    };
    schedule();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      resumeHandlerRef.current = null;
    };
  }, [polling, refresh]);
  const grant = async (id: ComputerPermissionId) => {
    setBusy(id);
    setError(null);
    try {
      await api.computerOpenPermission(id);
      setPolling(true);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  const reset = async () => {
    setBusy("reset");
    setError(null);
    try {
      setStatus(await api.computerResetPermissions());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  if (status && status.platform !== "macos") return (
    <div className="flex flex-col" data-testid="computer-use-settings">
      <RegisteredSetting setting="general.computerUse" stacked control={null} />
      <ul className="ml-8 list-disc space-y-1 px-4 pb-3.5 text-support leading-relaxed text-muted-foreground">
        {preconditions.map((item) => <li key={item}>{item}</li>)}
      </ul>
      {error && <div role="alert" className="px-4 pb-3 text-body text-destructive">{error}</div>}
    </div>
  );
  const unavailable = status?.helperUnavailableReason ?? null;
  const allGranted = status?.permissions.every((p) => p.status === "granted") ?? false;
  // Helpers from older versions trust whoever starts them (PRO-90), so this
  // version's helper is a new app to macOS and the app removes the old one's
  // permission at every launch. `legacyHelper` is what this launch's removal
  // reported; only a removal that failed asks the person to do it by hand.
  const legacy = !unavailable ? status?.legacyHelper ?? null : null;
  const explainNewHelper = Boolean(legacy) && !allGranted;
  const removalFailed = legacy?.removed === false;
  return (
    <div className="flex flex-col" data-testid="computer-use-settings">
      <RegisteredSetting setting="general.computerUse"
        description={
          unavailable
            ? `The TerminalX Computer Use Helper is missing (${unavailable}). Install TerminalX again so agents can use your apps.`
            : <>Allow these two for “TerminalX Computer Use Helper”.<RowDetail text="Only the helper needs them, never TerminalX itself. If TerminalX is listed under Accessibility or Screen Recording in System Settings, remove it there: otherwise every program an agent runs has those permissions too." /></>
        }
        control={
          !unavailable && status ? (
            <Button size="xs" variant="ghost" disabled={busy !== null} onClick={() => void reset()}>
              {busy === "reset" ? <ProcessingMark size="icon" tone="current" decorative /> : null}
              Reset permissions
            </Button>
          ) : null
        }
      />
      {!unavailable && (
        <div className="flex flex-col gap-2 px-4 pb-3.5">
          {COMPUTER_PERMISSIONS.map((permission) => {
            const state = status?.permissions.find((p) => p.id === permission.id)?.status ?? null;
            const granted = state === "granted";
            return (
              <div key={permission.id} className="flex items-center justify-between gap-4 py-1 ps-4">
                <div className="min-w-0">
                  <div className="text-body font-medium text-foreground">{permission.label}</div>
                  <div className="text-support leading-relaxed text-muted-foreground">{permission.description}</div>
                </div>
                <Button
                  size="sm"
                  variant="outline"
                  className="shrink-0"
                  disabled={granted || busy !== null || !status}
                  onClick={() => void grant(permission.id)}
                  aria-label={granted ? `${permission.label} allowed` : `Allow ${permission.label}`}
                >
                  {busy === permission.id ? <ProcessingMark size="icon" tone="current" decorative /> : granted ? <Check /> : null}
                  {granted ? "Allowed" : state === null ? "Checking…" : "Allow…"}
                </Button>
              </div>
            );
          })}
        </div>
      )}
      {(explainNewHelper || removalFailed) && (
        <div className="tx-quiet mx-4 mb-3.5 rounded-lg px-3 py-2 text-support leading-relaxed text-muted-foreground" role="note" data-testid="computer-use-upgrade-note">
          {explainNewHelper && (
            <p>
              <span className="font-medium text-foreground">If you allowed computer use in an earlier TerminalX:</span> its helper was replaced for security by "TerminalX Computer Use Helper", which only answers TerminalX itself. macOS treats it as a new app, so allow both for it here once more.
              {legacy?.removed ? " The old helper's permission has been removed." : ""}
            </p>
          )}
          {removalFailed && (
            <p className={explainNewHelper ? "mt-1.5" : undefined} role="alert">
              <span className="font-medium text-foreground">Remove the old helper yourself.</span> TerminalX could not remove the permission of the helper from an older version. Open System Settings → Privacy & Security and, under both Accessibility and Screen Recording, remove "TerminalX Computer Use" with the − button. Keep "TerminalX Computer Use Helper". While the old one is listed, any program on this Mac can use it to press TerminalX's buttons. TerminalX tries again each time it starts.
            </p>
          )}
        </div>
      )}
      {polling && !allGranted && (
        <div role="status" className="px-4 pb-3 text-support text-muted-foreground">Waiting for the macOS prompt… allow “TerminalX Computer Use Helper” in System Settings.</div>
      )}
      {error && <div role="alert" className="px-4 pb-3 text-body text-destructive">{error}</div>}
    </div>
  );
}
