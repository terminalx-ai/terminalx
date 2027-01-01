import { ArrowDownToLine } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { Facts } from "@/components/ui/page";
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
      <span className="flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-support text-muted-foreground" role="status">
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
    <CornerNotice
      label="Update available"
      data-testid="update-notice"
      icon={ArrowDownToLine}
      title={`TerminalX ${version} is ready`}
      onDismiss={() => dismissUpdateNotice(version)}
      actions={<>
        <Button size="sm" variant="secondary" onClick={() => void installUpdate()}>Update and relaunch</Button>
        <Button size="sm" variant="ghost" onClick={() => dismissUpdateNotice(version)}>Later</Button>
      </>}
    >
      The app relaunches when it is installed. Later keeps the Update button in the sidebar.
    </CornerNotice>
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
        width="max-w-[28rem]"
        aria-label="Update with work in progress"
        data-testid="update-choice"
      >
        <DialogHeader>
          <DialogTitle>Update to TerminalX {update.version}</DialogTitle>
          <DialogDescription>{work.length === 1 ? "This is still running. It can go on through the update." : "These are still running. They can go on through the update."}</DialogDescription>
        </DialogHeader>
        <ul className="max-h-40 space-y-1 overflow-y-auto text-body text-foreground scrollbar-thin">
          {work.map((item, index) => (
            <li key={index} className="flex min-w-0 items-baseline gap-2.5">
              <span aria-hidden className="size-1.5 shrink-0 -translate-y-px rounded-full bg-info" />
              <span className="min-w-0 break-words">{item}</span>
            </li>
          ))}
        </ul>
        <Facts
          className="mt-4 text-body"
          facts={[
            { label: "Keep running", value: "The app updates now. The runtime under this work updates by itself once the work ends." },
            { label: "Stop it", value: "Everything updates now. What was cut short does not resume by itself." },
          ]}
        />
        <DialogFooter>
          <Button variant="ghost" onClick={() => void chooseUpdate(null)} className="me-auto">Not now</Button>
          <Button variant="secondary" onClick={() => void chooseUpdate("now")}>Stop work and update</Button>
          <Button onClick={() => void chooseUpdate("whenDone")}>Keep work running</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
