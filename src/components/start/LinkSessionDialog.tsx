import { useEffect, useRef, useState } from "react";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Facts } from "@/components/ui/page";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cancelLinkSession, startLinkSession, useLinkSessionRequest } from "@/lib/linkSessionStart";

/**
 * "Start a session from a link?" (17.08, PRO-130): the session a
 * `terminalx://new` link asks for, named in full before anything is made.
 * Project, the branch it starts from, the issue and the prompt are each a
 * row; Cancel starts nothing, Create session starts it and opens it. While
 * the issue or the project's default branch is read, Create waits.
 */
export function LinkSessionDialog() {
  const request = useLinkSessionRequest();
  const cancel = useRef<HTMLButtonElement | null>(null);
  // Create waits until what the dialog says has been up a moment, and again after it changes.
  const armedAt = request?.armedAt ?? 0;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    let timer: number | undefined;
    // A timer can fire a millisecond before Date.now() reaches armedAt; then
    // wait again, or Create would stay disabled until something else renders.
    const tick = () => {
      const current = Date.now();
      setNow(current);
      if (current < armedAt) timer = window.setTimeout(tick, armedAt - current);
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [armedAt]);
  if (!request) return null;
  const { id, link, project, isGit, branch, issue, reading, blocked, busy, error } = request;
  const arming = now < armedAt;
  const lines = link.prompt ? link.prompt.split(/\r\n|\r|\n/).length : 0;
  const branchText = !isGit ? "No Git: runs in the project folder" : branch ? `from ${branch}` : reading ? "Reading the default branch…" : "from the default branch";
  return (
    <Dialog open onOpenChange={(open) => { if (!open) cancelLinkSession(); }}>
      <DialogContent
        data-link-session-dialog=""
        showClose={false}
        width="max-w-[28rem]"
        // Opened by another app, it starts on Cancel: a keypress meant for that app never starts a session.
        onOpenAutoFocus={(event) => { event.preventDefault(); cancel.current?.focus(); }}
      >
        <DialogHeader>
          <DialogTitle>Start a session from a link?</DialogTitle>
          <DialogDescription>Something outside TerminalX asks for this. Read it before you start.</DialogDescription>
        </DialogHeader>
        <div aria-label="The session the link asks for" role="group">
          <Facts className="text-body" facts={[
            { label: "Project", value: <span className="block truncate" title={project.path}>{project.name}</span> },
            { label: "Branch", value: <span className={isGit && branch ? "block truncate font-mono" : "text-muted-foreground"}>{branchText}</span> },
            !!link.linear && { label: "Issue", value: <span className="block truncate" data-link-issue="">
              {issue ? <><span className="font-mono">{issue.identifier}</span> {issue.title}</> : reading ? <span className="text-muted-foreground">Reading {link.linear}…</span> : <span className="font-mono">{link.linear}</span>}
            </span> },
          ]} />
          {link.prompt && (
            <div className="mt-4">
              <p className="text-support text-muted-foreground">Prompt{lines > 1 && <span data-link-prompt-lines=""> · {lines} lines</span>}</p>
              <div className="mt-1 max-h-40 overflow-y-auto whitespace-pre-wrap text-body text-foreground [overflow-wrap:anywhere] scrollbar-thin" data-link-prompt="">{link.prompt}</div>
            </div>
          )}
          {isGit && <p className="mt-4 text-support text-muted-foreground">Merge when green stays off for a session started from a link.</p>}
          {(blocked || error) && <p role="alert" className="mt-2 text-body text-destructive [overflow-wrap:anywhere]">{error ?? blocked}</p>}
        </div>
        <DialogFooter>
          <Button ref={cancel} variant="ghost" disabled={busy} onClick={cancelLinkSession}>Cancel</Button>
          <Button disabled={busy || reading || arming || !!blocked} aria-busy={busy || undefined} onClick={() => void startLinkSession(id)}>
            {busy && <ProcessingMark size="icon" tone="current" decorative />}
            Create session
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
