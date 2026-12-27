import { useState } from "react";
import { Download, KeyRound, RotateCw, UserRound } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { dismissAgentLoginNotice, restartAgentTabs, useAgentLoginNotices, type AgentLoginNotice } from "@/lib/agentLogins";
import { errorMessage } from "@/lib/api";

/** What became of an agent's API key or account (#980), with its running tabs one press from the new login (PRO-306). */
export function AgentLoginToasts() {
  return useAgentLoginNotices().map((notice) => <AgentLoginToast key={notice.id} notice={notice} />);
}

function AgentLoginToast({ notice }: { notice: AgentLoginNotice }) {
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const count = notice.stale.length;
  const Icon = notice.kind === "imported" ? Download : notice.kind === "account" ? UserRound : KeyRound;
  const restart = async () => {
    setRestarting(true);
    setError(null);
    try {
      await restartAgentTabs(notice.stale);
      dismissAgentLoginNotice(notice.id);
    } catch (e) {
      setError(`Could not restart every tab: ${errorMessage(e)}`);
      setRestarting(false);
    }
  };
  return (
    <CornerNotice
      label={notice.title}
      icon={Icon}
      tone={notice.kind === "removed" ? "neutral" : "done"}
      title={notice.title}
      error={error}
      busy={restarting}
      onDismiss={() => dismissAgentLoginNotice(notice.id)}
      actions={count > 0 && (
        <Button size="sm" variant="secondary" disabled={restarting} onClick={() => void restart()}>
          {restarting ? <ProcessingMark size="icon" tone="current" decorative /> : <RotateCw />} Restart {count} {count === 1 ? "tab" : "tabs"}
        </Button>
      )}
    >
      {notice.body}
    </CornerNotice>
  );
}
