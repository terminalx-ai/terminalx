import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import type { ConnectAttempt } from "@/lib/organizationGithubApp";

export function GithubConnectWaiting({ attempt, busy, open, cancel }: {
  attempt: ConnectAttempt;
  busy: boolean;
  open: (url: string) => void;
  cancel: () => void;
}) {
  const { installUrl, resumeUrl } = attempt;
  return (
    <div className="rounded-lg bg-well p-3 text-xs" role="status">
      <div className="flex items-start gap-2 text-muted-foreground">
        <ProcessingMark tone="current" decorative className="mt-0.5 size-3.5 shrink-0" />
        <span>
          {attempt.browserOpened
            ? "Finish in your browser by confirming the GitHub account and organization on the TerminalX page."
            : "Your browser did not open. Choose a link below to continue."}
          {resumeUrl && " If GitHub shows settings, choose Connect existing installation using the GitHub account linked to your TerminalX sign-in."}
        </span>
      </div>
      <div className="mt-2 flex flex-wrap gap-2 pl-5.5">
        {resumeUrl && (
          <Button variant="outline" size="sm" disabled={busy} onClick={() => open(resumeUrl)}>
            Connect existing installation
          </Button>
        )}
        {installUrl && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => open(installUrl)}>
            Open install page
          </Button>
        )}
        <Button variant="ghost" size="sm" disabled={busy} onClick={cancel}>Cancel</Button>
      </div>
    </div>
  );
}
