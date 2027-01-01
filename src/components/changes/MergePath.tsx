import { ChevronRight } from "@/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { StateWord } from "@/components/ui/page";
import { stepLine, useBranchStepView } from "@/lib/branchStepView";
import { checkCounts, isFailingCheck } from "@/lib/checks";
import { showPanelTab } from "@/lib/panelTab";
import type { PrCheck } from "@/lib/api";

const SHOWN_CAUSES = 3;

/** GitHub lists a check once for each run of it: the newest line per name is what someone reads. */
function failures(checks: readonly PrCheck[]): PrCheck[] {
  return [...new Map(checks.filter(isFailingCheck).map((check) => [check.name, check])).values()];
}

/**
 * The top of the Changes view: is this good enough to merge? One line says where the branch stands and one button is
 * the next step, the very step the session's header offers (`branchStepView`). A failing check says what failed. The
 * pull request itself, its checks and its reviewers are one press away, under the line. Nothing is drawn where the
 * session's header has no step: a cloud workspace, or a checkout without a session.
 */
export function MergePath({ sessionId, inChecks = false }: { sessionId?: string; /** In the Checks tab itself: no way there, and no frame of its own. */ inChecks?: boolean }) {
  const view = useBranchStepView(sessionId);
  if (!view) return null;
  const { snapshot, state } = view;
  const checks = snapshot.pr?.checks ?? [];
  const failing = failures(checks);
  const line = stepLine(view, failing.length);
  if (!line) return null;
  const counts = checkCounts(checks);
  const openPr = () => showPanelTab("branch");
  const showsFailures = !inChecks && state === "checksFailing" && failing.length > 0;
  return (
    <section aria-label="Next step" data-testid="merge-path" data-state={state} className={cn("shrink-0", !inChecks && "border-b border-hairline px-3 pt-3 pb-2.5")}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 basis-44">
          <StateWord tone={line.tone} live={line.tone === "working"} className="max-w-full text-body font-medium">
            <span className="text-foreground" data-testid="merge-path-title">{line.title}</span>
          </StateWord>
          <p className="ps-3 text-support text-muted-foreground">{line.why}</p>
        </div>
        {view.action && (view.enabled || view.busy) && (
          <Button size="sm" className="shrink-0" busy={view.busy} disabled={!view.enabled} onClick={view.run}>{view.label}</Button>
        )}
      </div>
      {showsFailures && (
        <ul className="mt-1.5 flex flex-col ps-1" aria-label="Failed checks">
          {failing.slice(0, SHOWN_CAUSES).map((check) => (
            <li key={check.name}>
              <button type="button" onClick={openPr} className="flex w-full min-w-0 items-baseline gap-2 rounded-md px-2 py-1 text-start text-dense outline-none hover:bg-veil focus-visible:ring-2 focus-visible:ring-ring/45">
                <span className="max-w-[50%] shrink-0 truncate text-foreground">{check.name}</span>
                <span className="min-w-0 truncate text-muted-foreground">{check.summary?.trim() || "See the log"}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {snapshot.pr && !inChecks && (
        <button type="button" onClick={openPr} data-testid="merge-path-pr" className="ms-1 mt-1 flex max-w-full items-center gap-1.5 rounded-md px-2 py-1 text-dense text-muted-foreground outline-none hover:bg-veil hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45">
          <span className="shrink-0 text-foreground">Pull request #{snapshot.pr.number}</span>
          {counts.total > 0 && <span className="min-w-0 truncate tabular-nums">{failing.length > SHOWN_CAUSES ? `${failing.length - SHOWN_CAUSES} more failed` : `${counts.passed} of ${counts.total} checks passed`}</span>}
          <ChevronRight aria-hidden className="size-3 shrink-0" />
        </button>
      )}
      {view.error ? <p role="alert" className="mt-1 ps-3 text-dense text-destructive">{view.error}</p>
        : view.notice && <p role="status" className="mt-1 ps-3 text-support text-muted-foreground">{view.notice}</p>}
    </section>
  );
}
