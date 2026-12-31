import { lazy, Suspense, useState } from "react";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { CircleX } from "@/icons";
import { errorMessage } from "@/lib/api";
import { localSessionBackend } from "@/lib/sessionBackend";
import { selectSession, setActiveTab, useSessionStore } from "@/lib/sessions";
import { trackSend } from "@/lib/trackSend";
import { setPrefs } from "@/lib/prefs";
import { dismissSetup, revealSetup, setupFixPrompt, setupLog, setupRunKey, useWorkspaceSetups, type WorkspaceSetup } from "@/lib/workspaceSetup";
import { isTerminalTab } from "@/lib/tabFront";
import { appWindow } from "@/lib/appWindow";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
const WorkspaceSetupPane = lazy(() => import("./WorkspaceSetupPane").then((m) => ({ default: m.WorkspaceSetupPane })));

export function showSetupLog(sessionId: string) {
  selectSession(sessionId);
  // A local workspace's setup runs in the drawer under the chat.
  setPrefs({ terminalDrawerOpen: true });
  revealSetup(sessionId);
}

export function WorkspaceSetupToasts() {
  const { runs, dismissed } = useWorkspaceSetups();
  return runs.filter((run) => run.status === "failed" && !dismissed.includes(setupRunKey(run))).map((run) => <SetupFailure key={setupRunKey(run)} run={run} />);
}

function SetupFailure({ run }: { run: WorkspaceSetup }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  const { sessions } = useSessionStore();
  const session = sessions.find((session) => session.id === run.sessionId);
  const tab = session?.tabs.find((tab) => tab.id === session.activeTab && !isTerminalTab(tab)) ?? session?.tabs.find((tab) => !isTerminalTab(tab));
  const ask = async () => {
    if (!tab || sending) return;
    setSending(true);
    setError(null);
    try {
      const log = await setupLog(run.sessionId, run.paneId);
      const backend = localSessionBackend(run.sessionId);
      const settle = trackSend(run.sessionId, tab.id, backend.patchTab);
      const outcome = await backend.send(tab.id, setupFixPrompt(run, log), []);
      settle(outcome);
      selectSession(run.sessionId);
      void setActiveTab(run.sessionId, tab.id).catch(() => {});
      dismissSetup(run);
    } catch (error) { setError(errorMessage(error)); }
    finally { setSending(false); }
  };
  return <>
    <CornerNotice
      icon={CircleX}
      tone="failed"
      title="Setup failed"
      error={error}
      busy={sending}
      onDismiss={() => dismissSetup(run)}
      dismissLabel="Dismiss setup failure"
      actions={<>
        {tab && <Button size="sm" variant="secondary" disabled={sending} onClick={() => void ask()}>{sending ? "Sending…" : "Ask agent to fix"}</Button>}
        <Button size="sm" variant="ghost" onClick={() => { if (appWindow() === "main") showSetupLog(run.sessionId); else setShowLog(true); }}>Show log</Button>
      </>}
    >
      <span className="block truncate">{session?.title ?? "Workspace setup"}{run.exitCode != null && ` · Exited with code ${run.exitCode}`}</span>
    </CornerNotice>
    {showLog && (
      <Dialog open={showLog} onOpenChange={setShowLog}>
        <DialogContent className="max-w-3xl">
          <DialogHeader><DialogTitle>Setup log</DialogTitle><DialogDescription>{session?.title ?? "Workspace setup"}</DialogDescription></DialogHeader>
          <div className="h-[50vh] min-h-0"><Suspense fallback={null}><WorkspaceSetupPane run={run} /></Suspense></div>
        </DialogContent>
      </Dialog>
    )}
  </>;
}
