import { ArrowDownToLine, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { WithTooltip } from "@/components/ui/tooltip";
import { chooseUpdate, dismissUpdateNotice, installUpdate, useUpdate, type UpdateState } from "@/lib/updates";

/**
 * The sidebar footer's Update button while an update is ready or installing. `compact`: the icon row's form, the icon
 * alone at the row's icon size, its label in the tooltip and for assistive tech.
 */
export function UpdateButton({ compact = false }: { compact?: boolean } = {}) {
  const { state } = useUpdate();
  if (state.kind === "installing") {
    if (compact) {
      return (
        <WithTooltip label={`Installing update, ${state.pct}%`} side="top">
          <span
            className="flex size-7 shrink-0 items-center justify-center rounded-lg text-muted-foreground @max-[220px]/sidebar-footer:size-6"
            role="status"
            aria-label={`Installing update, ${state.pct}%`}
          >
            <ProcessingMark tone="current" decorative className="size-3.5" />
          </span>
        </WithTooltip>
      );
    }
    return (
      <span className="flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground" role="status">
        <ProcessingMark tone="current" decorative className="size-3.5" /> {state.pct}%
      </span>
    );
  }
  // While the card asks what to do about the runtime, the button stays where it was.
  if (state.kind !== "available" && state.kind !== "choosing") return null;
  const label = `Install TerminalX ${state.update.version} and relaunch`;
  return (
    <WithTooltip label={label} side="top">
      {compact ? (
        <Button
          variant="accent"
          className="size-7 shrink-0 rounded-lg px-0 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 [&_svg]:size-4 @max-[220px]/sidebar-footer:size-6"
          aria-label={label}
          onClick={() => void installUpdate()}
          data-testid="sidebar-update"
        >
          <ArrowDownToLine aria-hidden />
        </Button>
      ) : (
        <Button size="sm" variant="accent" className="h-7 shrink-0 gap-1.5 px-2.5" onClick={() => void installUpdate()} data-testid="sidebar-update">
          <ArrowDownToLine /> Update
        </Button>
      )}
    </WithTooltip>
  );
}

/**
 * A notification card in the bottom-right notification deck with other
 * notifications when an update is found: what it is and a button to install
 * it. "Later" or Dismiss closes it for this version; the sidebar's Update
 * button stays until it is installed.
 */
export function UpdateNotice() {
  const { state, noticeDismissed } = useUpdate();
  if (state.kind === "choosing") return <UpdateChoiceCard state={state} />;
  if (state.kind !== "available" || noticeDismissed) return null;
  const version = state.update.version;
  return (
    <aside
      role="status"
      aria-label="Update available"
      data-testid="update-notice"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        dismissUpdateNotice(version);
      }}
      className="pointer-events-auto flex items-start gap-2.5 rounded-xl bg-popover p-3 text-sm text-card-foreground shadow-surface hairline animate-fade-in"
    >
      <ArrowDownToLine className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="font-medium">Update available</p>
        <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">TerminalX {version} is ready to install. The app relaunches when it is done.</p>
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Button size="sm" variant="accent" onClick={() => void installUpdate()}>
            Update and relaunch
          </Button>
          <Button size="sm" variant="ghost" onClick={() => dismissUpdateNotice(version)}>
            Later
          </Button>
        </div>
      </div>
      <button
        type="button"
        aria-label="Dismiss"
        onClick={() => dismissUpdateNotice(version)}
        className="rounded-sm p-0.5 text-faint outline-none hover:bg-veil-strong hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        <X className="size-3.5" />
      </button>
    </aside>
  );
}

/**
 * Updating would cut something short (#766): the runtime outlives the app,
 * and moving to the one the update comes with stops what it runs. Asked once,
 * before anything installs; the relaunched app follows the answer and asks
 * nothing. Closing it updates nothing.
 */
function UpdateChoiceCard({ state }: { state: Extract<UpdateState, { kind: "choosing" }> }) {
  const { update, work } = state;
  return (
    <Dialog open onOpenChange={(next) => { if (!next) void chooseUpdate(null); }}>
      <DialogContent
        showClose={false}
        width="max-w-[26rem]"
        aria-label="Update with work in progress"
        data-testid="update-choice"
        className="p-4"
      >
        <button type="button" aria-label="Not now" onClick={() => void chooseUpdate(null)} className="absolute right-2 top-2 rounded-md p-1 text-faint hover:bg-veil-raised hover:text-foreground">
          <X className="size-3.5" />
        </button>
        <div className="flex items-start gap-2.5 pr-5">
          <ArrowDownToLine className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
          <div className="min-w-0 text-xs leading-relaxed text-muted-foreground">
            <DialogTitle className="text-sm font-medium text-foreground">Update to TerminalX {update.version}</DialogTitle>
            <DialogDescription className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              TerminalX can relaunch while this work continues.
            </DialogDescription>
            <ul className="mt-1 max-h-32 list-disc overflow-y-auto pl-4">
              {work.map((item, index) => <li key={index}>{item}</li>)}
            </ul>
            <p className="mt-1.5"><strong>Keep work running</strong> updates the app now. The background runtime updates automatically when the work finishes.</p>
            <p className="mt-1"><strong>Stop work and update</strong> interrupts the listed work. Unfinished turns won’t resume automatically.</p>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap justify-end gap-2">
          <Button size="sm" variant="ghost" onClick={() => void chooseUpdate("now")}>
            Stop work and update
          </Button>
          <Button size="sm" variant="accent" onClick={() => void chooseUpdate("whenDone")}>
            Keep work running
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
