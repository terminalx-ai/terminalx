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
    <div className="text-body" role="status">
      <div className="flex items-start gap-2.5">
        <ProcessingMark tone="info" decorative className="mt-0.5 size-4 shrink-0" />
        <div className="min-w-0 text-muted-foreground">
          <p className="text-body font-medium text-foreground">{attempt.browserOpened ? "Finish in your browser" : "Your browser did not open"}</p>
          <p className="mt-0.5">
            {attempt.browserOpened
              ? "Confirm the GitHub account and organization on the TerminalX page."
              : "Choose a link below to continue."}
            {resumeUrl && " If GitHub shows settings, choose Connect existing installation using the GitHub account linked to your TerminalX sign-in."}
          </p>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5 ps-6.5">
        {resumeUrl && (
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => open(resumeUrl)}>
            Connect existing installation
          </Button>
        )}
        {installUrl && (
          <Button variant={resumeUrl ? "ghost" : "secondary"} size="sm" disabled={busy} onClick={() => open(installUrl)}>
            Open install page
          </Button>
        )}
        <Button variant="ghost" size="sm" disabled={busy} onClick={cancel}>Cancel</Button>
      </div>
    </div>
  );
}
