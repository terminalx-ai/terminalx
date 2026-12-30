import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { agent, errorMessage } from "@/lib/api";
import { noteSecretsGiven, useSecretApproval, type SecretApproval } from "@/lib/secretApprovals";
import { limitTime } from "@terminalx/portable/heldQueue";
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
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(() => approval.expiresAtMs <= Date.now());
  useEffect(() => {
    if (over) return;
    const timer = window.setTimeout(() => setOver(true), Math.max(0, approval.expiresAtMs - Date.now()));
    return () => window.clearTimeout(timer);
  }, [approval.expiresAtMs, over]);

  const startAgain = async () => {
    setStarting(true);
    setError(null);
    try {
      const now = await agent.restartWithApprovals(approval.sessionId, approval.tabId);
      noteSecretsGiven(approval.sessionId, approval.tabId, now ? "now" : "withNextMessage");
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setStarting(false);
    }
  };

  // The restart is a stop as well, so messages that waited in the chat's queue wait on until they are resumed.
  const text = approval.given === "now"
    ? "The agent has started again with the secret. Write to it to go on, or resume the messages that wait."
    : error ?? (over
      ? approval.given
        ? "This approval is over. The agent has the secret if you wrote to it in time. If not, it can ask again."
        : "The 5 minutes of this approval are over. The agent can ask again."
      : approval.given
        ? `The agent gets the secret with your next message, until ${limitTime(approval.expiresAtMs)}.`
        : "Approved. Start the agent again within 5 minutes to give it the secret. Stop gives the approval up.");
  const failed = error !== null && approval.given !== "now";
  return (
    <div data-testid="secret-approval-note" className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border-subtle bg-surface-subtle px-3 py-2 text-xs">
      <p role={failed ? "alert" : "status"} className={failed ? "min-w-0 flex-1 basis-48 text-destructive" : "min-w-0 flex-1 basis-48 text-muted-foreground"}>{text}</p>
      {!over && !approval.given && (
        <Button type="button" size="sm" variant="outline" className="shrink-0" disabled={starting} title="Stops the agent and starts it again. The conversation goes on." onClick={() => void startAgain()}>
          Start it again
        </Button>
      )}
    </div>
  );
}
