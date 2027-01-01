import { isMachineKey } from "@/types/target";
import { lazy, Suspense, useState } from "react";
import { Switch } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const MergedCleanupSettings = lazy(() => import("@/components/settings/MergedCleanupSettings").then((m) => ({ default: m.MergedCleanupSettings })));
import { mergedCleanupOn, useMergedCleanup } from "@/lib/mergedCleanup";
import { canFixChecks, TRIAL_RUN_HELD } from "@/lib/issuePipeline";
import { automates, type usePipelineLaunch } from "@/lib/pipelineLaunch";

const TRIAL_LABEL = { choice: "Start in Trial", held: "In Trial" };

/**
 * The pipeline's launch switches. `plain` draws them for a section that is
 * already set apart (the Branch tab's Autopilot): no card of their own, and
 * the explanation cut to a line each.
 */
export function PipelineLaunchControls({ launch, disabled, plain = false }: { launch: ReturnType<typeof usePipelineLaunch>; disabled: boolean; plain?: boolean }) {
  const cleanup = useMergedCleanup();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const keeps = !launch.projectPath || !mergedCleanupOn(cleanup.settings, launch.projectPath);
  const on = automates(launch.value);
  // Switched off as a whole, a switch turned on here is on by itself.
  const change = (patch: Parameters<typeof launch.change>[0]) => launch.change(on ? patch : { autoMerge: false, resolveConflicts: false, ...patch });
  const unavailable = launch.unavailable ?? (!launch.settings.enabled ? "Autopilot is off for this project." : undefined);
  return <div role="group" aria-label="Session automation" className={plain ? "flex min-w-0 w-full flex-col gap-2.5 text-body" : "flex min-w-0 w-full flex-col gap-2.5 text-body"}>
    <label className="flex items-center justify-between gap-2"><span>Resolve conflicts automatically</span>
      <Switch aria-label="Resolve conflicts automatically" checked={on && launch.value.resolveConflicts} disabled={disabled || !!unavailable} onCheckedChange={(resolveConflicts) => change({ resolveConflicts })} /></label>
    {launch.trial ? <label className="flex items-center justify-between gap-2"><span>{TRIAL_LABEL[launch.trial]}</span>
      <Switch aria-label={TRIAL_LABEL[launch.trial]} checked={!!launch.value.trial} disabled={disabled || !!unavailable || launch.trial === "held"} onCheckedChange={(trial) => launch.change({ trial })} /></label>
    : <label className="flex items-center justify-between gap-2"><span>Merge when green</span>
      <Switch aria-label="Merge when green" checked={on && launch.value.autoMerge} disabled={disabled || !!unavailable || !!launch.mergeUnavailable || launch.settings.requirePerson} onCheckedChange={(autoMerge) => change({ autoMerge })} /></label>}
    {!launch.mergeUnavailable && canFixChecks(launch.settings) && <label className="flex items-center justify-between gap-2" title={on ? undefined : "Turn on another Autopilot switch first. This one does not start a run."}><span>Fix failed checks</span>
      <Switch aria-label="Fix failed checks" checked={!!launch.value.fixChecks} disabled={disabled || !!unavailable || !on} onCheckedChange={(fixChecks) => launch.change({ fixChecks })} /></label>}
    {!unavailable && !on && !plain && <p className="text-faint">With these off, the agent writes code and nothing follows: no pull request, no review.</p>}
    {!unavailable && launch.trial && (on || plain) && <p className="text-faint">{launch.trial === "held" ? TRIAL_RUN_HELD : "This project is in Trial. Autopilot opens a pull request, reviews it, records what Auto would have done, and stops at Ready to merge."}</p>}
    {!unavailable && !launch.trial && (on || plain) && <p className="text-faint">{plain ? "Opens a pull request and reviews it. Without merge, it stops at Ready to merge."
      : launch.value.autoMerge ? "TerminalX opens a pull request, reviews it, and merges it once its checks pass."
      : "TerminalX opens a pull request and reviews it, then stops at Ready to merge."}</p>}
    {(unavailable || launch.mergeUnavailable || launch.settings.requirePerson) && <p className="text-faint">{unavailable ?? launch.mergeUnavailable ?? "This project requires a person to merge."}</p>}
    {/* A machine cleans up as it is set up there; this computer's settings say nothing of it. */}
    {isMachineKey(launch.projectPath) ? null : plain
      ? <p className="text-faint">{keeps ? "Workspace kept after merge" : `Workspace deleted ${cleanup.settings.graceMinutes} min after merge`} · <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => setSettingsOpen(true)}>Change</button></p>
      : <p className="text-faint">Delete the workspace after merge: {keeps ? "off; workspace will be kept" : `on, after ${cleanup.settings.graceMinutes} min`}. <button type="button" className="rounded text-muted-foreground underline decoration-hairline-strong underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45" onClick={() => setSettingsOpen(true)}>Change project cleanup settings</button></p>}
    {settingsOpen && (
      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent>
          <DialogHeader><DialogTitle>Merged workspace cleanup</DialogTitle></DialogHeader>
          <Suspense fallback={null}><MergedCleanupSettings /></Suspense>
        </DialogContent>
      </Dialog>
    )}
  </div>;
}
