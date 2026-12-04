import { useEffect, useState } from "react";
import { Check, CircleAlert, Loader2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { JiraConnectForm } from "@/components/session/ConnectJira";
import { errorMessage, issues, type JiraStatus } from "@/lib/api";
import { forgetIssueViewers } from "@/lib/issueViewer";
import { secretStoreThe } from "@/lib/platform";

/**
 * Settings → Integrations → Jira, while Settings → Experimental → Jira is on:
 * the site, e-mail and API token Jira issues are read with. The token is
 * kept in the system's secret store and never shown again.
 */
export function JiraAccountRow({ revision }: { revision?: number }) {
  const [status, setStatus] = useState<JiraStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    issues
      .jiraStatus()
      .then((next) => live && next && typeof next.connected === "boolean" && setStatus(next))
      .catch(() => live && setStatus({ connected: false }));
    return () => {
      live = false;
    };
  }, [revision]);

  const disconnect = async () => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await issues.jiraClear());
      forgetIssueViewers("jira");
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  };

  const jira: JiraStatus = status ?? { connected: false };
  const description = jira.connected
    ? `Connected to ${jira.site ?? "your site"} as ${jira.viewer ?? jira.email ?? "you"}. The API token is in ${secretStoreThe}. TerminalX reads issues only.`
    : "Connect your Jira Cloud site with your e-mail and an API token. TerminalX reads issues only.";

  return (
    <div className="py-3" data-testid="jira-row">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-xs font-medium">
            <span>Jira</span>
            {jira.connected ? (
              <span className="inline-flex items-center gap-1 text-2xs font-normal text-add">
                <Check className="size-3" /> {jira.email}
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-2xs font-normal text-faint">
                <CircleAlert className="size-3" /> Not connected
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{description}</p>
        </div>
        {jira.connected && (
          <Button size="sm" variant="outline" className="shrink-0" disabled={busy} onClick={() => void disconnect()}>
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}
            Disconnect
          </Button>
        )}
      </div>
      {status && !jira.connected && (
        <div className="mt-2">
          <JiraConnectForm
            onConnected={(next) => {
              forgetIssueViewers("jira");
              setStatus(next);
            }}
          />
        </div>
      )}
      {(error || jira.lastError) && (
        <div role="alert" className="mt-2 text-xs text-destructive">
          {error ?? jira.lastError}
        </div>
      )}
    </div>
  );
}
