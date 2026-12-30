import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { agent, errorMessage } from "@/lib/api";
import { useSecretApproval, type SecretApproval } from "@/lib/secretApprovals";
import { SecretRequestCard, type SecretRequestCardData, type SecretRequestCardState } from "./SecretRequestCard";

/** A secret request in the chat, and while its approval holds, how the agent gets the secret. */
export function SecretToolRow({ callId, request, state }: { callId: string; request: SecretRequestCardData; state: SecretRequestCardState }) {
  const approval = useSecretApproval({ callId, requestId: request.requestId });
  return (
    <div className="my-2 space-y-2">
      <SecretRequestCard request={request} state={approval ? "approved" : state} />
      {approval && <ApprovalNote key={approval.requestId} approval={approval} />}
    </div>
  );
}

/**
 * A running agent cannot be given a new environment, so an approved secret reaches it only when it starts. The button
 * is the one restart that keeps the approval: stopping the agent any other way drops it.
 */
function ApprovalNote({ approval }: { approval: SecretApproval }) {
  const [step, setStep] = useState<"waits" | "starting" | "started">("waits");
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(() => approval.expiresAtMs <= Date.now());
  useEffect(() => {
    if (over) return;
    const timer = window.setTimeout(() => setOver(true), Math.max(0, approval.expiresAtMs - Date.now()));
    return () => window.clearTimeout(timer);
  }, [approval.expiresAtMs, over]);

  const startAgain = async () => {
    setStep("starting");
    setError(null);
    try {
      await agent.restartWithApprovals(approval.sessionId, approval.tabId);
      setStep("started");
    } catch (cause) {
      setError(errorMessage(cause));
      setStep("waits");
    }
  };

  const text = error ?? (step === "started"
    ? "The agent starts again and gets the secret. Write to it to go on."
    : over
      ? "The 5 minutes of this approval are over. The agent can ask again."
      : "Approved. The agent gets it the next time it starts, within 5 minutes.");
  return (
    <div data-testid="secret-approval-note" className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border-subtle bg-surface-subtle px-3 py-2 text-xs">
      <p role={error ? "alert" : "status"} className={error ? "min-w-0 flex-1 basis-48 text-destructive" : "min-w-0 flex-1 basis-48 text-muted-foreground"}>{text}</p>
      {!over && !error && step !== "started" && (
        <Button type="button" size="sm" variant="outline" className="shrink-0" disabled={step === "starting"} title="Stops the agent and starts it again. The conversation goes on." onClick={() => void startAgain()}>
          Start it again
        </Button>
      )}
    </div>
  );
}
