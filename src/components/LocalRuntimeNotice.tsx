import { isMac, secretStoreShort } from "@/lib/platform";
import { useEffect, useState } from "react";
import { CircleX, ShieldAlert, WifiOff } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { InNoticeColumn } from "@/components/ui/NoticeColumn";
import { RuntimeStartFailedDialog } from "@/components/RuntimeStartFailedDialog";
import { MachineHostError } from "@/components/machines/MachineHostError";
import { errorMessage, type LocalRuntimeOutdated, type LocalRuntimeUnproven, type LocalRuntimeRestart, type LocalRuntimeRestartRefused, type LocalRuntimeWorkItem } from "@/lib/api";
import { bootLocalRuntime, proveLocalRuntimeWindow, reconnectLocalRuntime, replaceLocalRuntime, restartLocalRuntime, useLocalRuntime } from "@/lib/localRuntime";

/** What a long explanation scrolls in, so the card never grows past the corner it sits in. */
const LONG = "max-h-32 space-y-1.5 overflow-y-auto pe-1 scrollbar-thin";

/** What makes the window's key readable again: on a Mac its login Keychain; elsewhere the system's secret store. */
const UNLOCK = isMac ? "unlock your login Keychain" : `make sure ${secretStoreShort} is unlocked`;

/** A short gap says nothing: most reconnect before anyone would notice. */
export const QUIET_MS = 3_000;
/** Past this a failure is no blip, and asking for an attempt now may help. */
export const STALLED_MS = 2 * 60_000;

/** Connection health only: a gap never means an agent stopped (#643). The
 * desktop reconnects by itself; this says so, and asks for nothing unless
 * retrying cannot help or has not helped for minutes. A runtime that stopped
 * answering is the exception: only restarting it helps (#661). So is one
 * older than the app (#730) that the desktop failed to replace: it is never
 * left behind silently (#766). One still waiting to be replaced, handed over
 * at once when it can be (#765) or once its agents' turns are done, is the
 * status bar's to show (`RuntimeStatus`), as an update chose before it
 * installed, and so is one being replaced, or whose handover waits for a
 * quiet moment (PRO-589): nothing is asked of anyone, so nothing is put
 * over the composer. A runtime that exited while starting holds the window
 * with a dialog of its own (PRO-287). */
export function LocalRuntimeNotice() {
  const { state, readAt } = useLocalRuntime();
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  /** The older runtime whose notice was hidden: it comes back for another. */
  const [hidden, setHidden] = useState<string | null>(null);
  /** An unavailable-runtime notice dismissed for its current message: clears on recovery or a different error. */
  const [hiddenUnavailable, setHiddenUnavailable] = useState<string | null>(null);
  useEffect(() => { void bootLocalRuntime(); }, []);
  useEffect(() => {
    if (state?.state === "connected") setHiddenUnavailable(null);
  }, [state?.state]);
  const down = state?.state === "connecting" ? state.downMs + Math.max(0, now - readAt) : 0;
  // Shown again as the gap crosses each threshold, without asking again.
  useEffect(() => {
    if (state?.state !== "connecting") return;
    const next = [QUIET_MS, STALLED_MS].find((threshold) => threshold > down);
    if (next === undefined) return;
    const timer = setTimeout(() => setNow(Date.now()), next - down);
    return () => clearTimeout(timer);
  }, [state, readAt, down]);

  // A runtime handed over, or waiting for its moment to be, keeps
  // everything running and asks for nothing: it is the status bar's alone
  // to show. A notice here sat over the composer for as long as that took.
  if (state?.state === "updating" && state.keeping) return null;
  if (state?.state === "updating") {
    return (
      <InNoticeColumn>
        <CornerNotice label="Local runtime version" data-local-runtime-notice="" lead={<ProcessingMark tone="info" decorative className="mt-0.5 size-4 shrink-0" />} title="Updating the TerminalX runtime">
          {`Stopping the ${state.from ?? "older"} runtime and starting ${state.to}, the one this app came with. Each agent picks up its conversation again when its tab starts.`}
        </CornerNotice>
      </InNoticeColumn>
    );
  }
  if (state?.state === "connected" && state.outdated?.failed && hidden !== state.epoch) {
    const { epoch } = state;
    return <SwitchFailedNotice key={epoch} epoch={epoch} outdated={state.outdated} onHide={() => setHidden(epoch)} />;
  }
  if (state?.state === "connected" && state.unproven && hidden !== state.epoch) {
    const { epoch } = state;
    return <UnprovenNotice key={epoch} unproven={state.unproven} onHide={() => setHidden(epoch)} />;
  }
  if (state?.state === "unresponsive") {
    // Reconnecting would reach the same wedged process; only a restart
    // recovers. Only the runtime this window found not responding: another
    // window may already have replaced it.
    return <UnresponsiveNotice key={state.epoch ?? ""} epoch={state.epoch} message={state.message} keeps={state.keeps} />;
  }
  // A runtime that exited as it started fails again on every attempt: this
  // says what failed and holds the window (PRO-287). A gap does not.
  if (state?.state === "unavailable" && state.startFailed) return <RuntimeStartFailedDialog failed={state.startFailed} />;
  if (state?.state !== "connecting" && state?.state !== "unavailable") return null;
  if (state.state === "connecting" && down < QUIET_MS) return null;
  const retry = async () => {
    setBusy(true);
    try { await reconnectLocalRuntime(); } finally { setBusy(false); }
  };
  const reconnecting = state.state === "connecting" && down < STALLED_MS
    ? `${state.terminal ? "Reconnecting terminal output" : "Reconnecting"}… (attempt ${state.attempt})`
    : null;
  const unavailableKey = !reconnecting ? `${state.state}:${state.message ?? ""}` : null;
  if (unavailableKey !== null && hiddenUnavailable === unavailableKey) return null;
  const isOtherWindow = !reconnecting && /another terminalx window/i.test(state.message ?? "");
  return (
    <InNoticeColumn>
      <CornerNotice
        label="Local runtime connection"
        data-local-runtime-notice=""
        icon={reconnecting ? undefined : WifiOff}
        lead={reconnecting ? <ProcessingMark tone="info" decorative className="mt-0.5 size-4 shrink-0" /> : undefined}
        tone="attention"
        title={reconnecting ?? (isOtherWindow ? "Connected in another TerminalX window" : "Live connection unavailable")}
        onDismiss={unavailableKey !== null ? () => setHiddenUnavailable(unavailableKey) : undefined}
        actions={!reconnecting && <Button variant="secondary" size="sm" disabled={busy} onClick={() => void retry()}>{busy ? "Reconnecting…" : "Try again"}</Button>}
      >
        {reconnecting
          ? "Agents and terminal commands keep running."
          : isOtherWindow
            ? `Your sessions are safe. ${state.message}`
            : state.message}
      </CornerNotice>
    </InNoticeColumn>
  );
}

/** While Bots is on, a runtime whose window's key is pinned takes for its window only a registrant that proves it
 * with the window's Keychain key (PRO-489). This app could not, so the runtime shows what runs but takes no session
 * or terminal change from it: it says so, and why, and Try again registers again with the proof once Keychain is
 * unlocked. Nothing is restarted and nothing that was refused is sent again. A runtime started without the key
 * (Keychain could not be read at its launch) holds bots by where a command comes from alone: that is said too, with
 * the way to restart it with the key, and can be hidden. One that pinned another key than this window's Keychain holds
 * now (it was replaced since) cannot be repaired by Try again: Restart runtime is offered in its place (PRO-507). */
export function UnprovenNotice({ unproven, onHide }: { unproven: LocalRuntimeUnproven; onHide: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const prove = async () => {
    setBusy(true);
    setFailure(null);
    try {
      await proveLocalRuntimeWindow();
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };
  if (!unproven.pinned) {
    return (
      <InNoticeColumn>
        <CornerNotice label="Local runtime window" data-local-runtime-notice="" data-testid="local-runtime-unpinned" icon={ShieldAlert} tone="attention" title="Bots are held less strictly on this runtime" onDismiss={onHide} dismissLabel="Hide">
          <div className={LONG}>
            <p>{unproven.why}</p>
            <p>{`To have it check this window's proof, ${UNLOCK}, then in Settings → Updates and devices → Machines and SSH choose Create pairing code: TerminalX restarts its runtime with the key, or offers Restart runtime there.`}</p>
          </div>
        </CornerNotice>
      </InNoticeColumn>
    );
  }
  return (
    <InNoticeColumn>
      <CornerNotice
        label="Local runtime window"
        data-local-runtime-notice=""
        data-testid="local-runtime-unproven"
        icon={ShieldAlert}
        tone="attention"
        title="This window can't change sessions or terminals"
        error={failure}
        onDismiss={onHide}
        dismissLabel="Hide"
        actions={unproven.restart
          ? <MachineHostError error={unproven.restart} onRestarted={() => {}} stacked />
          : <Button variant="secondary" size="sm" disabled={busy} onClick={() => void prove()}>{busy ? "Trying…" : "Try again"}</Button>}
      >
        <div className={LONG}>
          <p>
            {unproven.restart
              ? `While Bots is on, the TerminalX runtime takes changes only from a window that proves it is TerminalX with its key in ${secretStoreShort}, and that key was replaced after this runtime started, so only a restart lets it check this window's. Agents and terminals keep running until then.`
              : `While Bots is on, the TerminalX runtime takes changes only from a window that proves it is TerminalX with its key in ${secretStoreShort}, and this one couldn't. ${UNLOCK[0].toUpperCase()}${UNLOCK.slice(1)} and allow TerminalX access if asked, then choose Try again. Agents and terminals keep running.`}
          </p>
          <p data-testid="local-runtime-unproven-services">
            Until then, terminalx commands that need this window (browser, computer, cloud, share and machine) fail too.
          </p>
          <p data-testid="local-runtime-unproven-why">{unproven.why}</p>
        </div>
      </CornerNotice>
    </InNoticeColumn>
  );
}

/** A runtime that stopped answering (#661). One that can be handed over is
 * restarted keeping what it runs (#765); when that cannot be done, nothing is
 * stopped, and the reader is asked: to stop only what the handover cannot
 * carry, or everything it runs. Any other runtime is restarted by stopping
 * it, with its agents and terminals, as it says. */
function UnresponsiveNotice({ epoch, message, keeps }: { epoch: string | null; message: string; keeps: boolean }) {
  const [restarting, setRestarting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  /** A restart keeping what it runs was refused: it is the reader's call now. */
  const [refused, setRefused] = useState(false);
  const [unkept, setUnkept] = useState<string[]>([]);
  /** What it named, as the runtime names it: what stopping those sends back. */
  const [stop, setStop] = useState<LocalRuntimeWorkItem[]>([]);
  const restart = async (how: LocalRuntimeRestart) => {
    setRestarting(true);
    setFailure(null);
    try {
      await restartLocalRuntime(epoch, how, how === "stoppingUnkept" ? stop : []);
    } catch (error) {
      setFailure(errorMessage(error));
      const refusal = error as Partial<LocalRuntimeRestartRefused> | null;
      setUnkept(Array.isArray(refusal?.unkept) ? refusal.unkept : []);
      setStop(Array.isArray(refusal?.stop) ? refusal.stop : []);
      setRefused(keeps && how !== "stoppingAll");
    } finally {
      setRestarting(false);
    }
  };
  const offer = keeps
    ? "Restarting it hands its agents and terminals to a fresh runtime, and they keep running."
    : "Restarting it stops the agents and terminals it runs; each agent picks up its conversation again when its tab starts.";
  return (
    <InNoticeColumn>
      <CornerNotice
        label="Local runtime connection"
        data-local-runtime-notice=""
        icon={CircleX}
        tone="failed"
        title="TerminalX runtime is not responding"
        actions={<>
          {!refused && <Button variant="secondary" size="sm" disabled={restarting} onClick={() => void restart(keeps ? "keeping" : "stoppingAll")}>{restarting ? "Restarting…" : "Restart runtime"}</Button>}
          {refused && unkept.length > 0 && <Button variant="secondary" size="sm" disabled={restarting} onClick={() => void restart("stoppingUnkept")}>{restarting ? "Restarting…" : unkept.length === 1 ? "Restart, stopping that" : "Restart, stopping those"}</Button>}
          {refused && <Button variant="ghost" size="sm" disabled={restarting} onClick={() => void restart("stoppingAll")}>Stop and restart</Button>}
        </>}
      >
        <div className={LONG}>
          <p>{message} {offer}</p>
          {failure && <p role="alert" className="text-destructive">{failure}</p>}
          {refused && unkept.length > 0 && <ul className="list-disc pl-4">{unkept.map((item, index) => <li key={index}>{item}</li>)}</ul>}
          {refused && <p>{unkept.length > 0 ? `Restarting it stopping ${unkept.length === 1 ? "that" : "those"} keeps everything else running. ` : ""}Stopping it instead stops everything it runs; each agent picks up its conversation again when its tab starts.</p>}
        </div>
      </CornerNotice>
    </InNoticeColumn>
  );
}

/** The desktop failed to replace a runtime older than the app (#730), by
 * itself or as an update chose (#766): why, and a retry. One that can be
 * handed over keeps what it runs (#765); any other is stopped with it, and
 * each agent picks up its conversation again when its tab starts. Only the
 * runtime this window was told about: another window may already have
 * replaced it. Hidden, the status bar still says so. */
function SwitchFailedNotice({ epoch, outdated, onHide }: { epoch: string; outdated: LocalRuntimeOutdated; onHide: () => void }) {
  const [restarting, setRestarting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const { running, app, problem, keeps, work, unkept } = outdated;
  // Handed over, trying again stops only what is listed here, and that is
  // what is sent: anything else it cannot carry is refused, and listed.
  const listed = keeps && work !== null && work.length > 0 ? work : [];
  const restart = async () => {
    setRestarting(true);
    setFailure(null);
    try { await replaceLocalRuntime(epoch, keeps ? unkept : []); }
    catch (error) { setFailure(errorMessage(error)); }
    finally { setRestarting(false); }
  };
  return (
    <InNoticeColumn>
      <CornerNotice
        label="Local runtime version"
        data-local-runtime-notice=""
        icon={CircleX}
        tone="failed"
        title="TerminalX runtime was not updated"
        onDismiss={onHide}
        dismissLabel="Hide"
        actions={<Button variant="secondary" size="sm" disabled={restarting} onClick={() => void restart()}>{restarting ? "Restarting…" : "Try again"}</Button>}
      >
        <div className={LONG}>
          <p>The runtime running your agents is {running ? `version ${running}` : "an earlier version"}; this app is {app}. {keeps ? "Handing it over" : "Moving"} to {app} failed, and it does not try again by itself.</p>
          {(failure ?? problem) && <p role="alert" className="text-destructive">{failure ?? problem}</p>}
          {listed.length > 0 && <ul className="list-disc pl-4">{listed.map((item, index) => <li key={index}>{item}</li>)}</ul>}
          <p>{!keeps ? "Trying again stops its agents, and its terminals and whatever they run; each agent picks up its conversation again when its tab starts."
            : listed.length > 0 ? `Trying again stops only ${listed.length === 1 ? "that, which it cannot carry over" : "those, which it cannot carry over"}, and keeps everything else running.`
            : "Trying again keeps its agents and terminals running."}</p>
        </div>
      </CornerNotice>
    </InNoticeColumn>
  );
}
