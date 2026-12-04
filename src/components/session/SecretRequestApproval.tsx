/**
 * Live Chat Approval Wrapper for `SecretRequestCard` (PRO-619).
 *
 * Bridges a pending `secret_request` ask in `Chat` / `RecoveryBanner` to
 * `parse_op_secret_ref` & `evaluate_dpop_scope_narrowing` before answering
 * the underlying permission request. Never exposes raw secret values.
 */
import { useCallback, useMemo, useState, type ReactNode } from "react";
import type { PendingAsk } from "@/lib/transcript";
import {
  extractSecretRequestData,
  extractSecretRequestScopes,
  resolveSecretRequestOptionId,
  validateSecretApproval,
} from "@/lib/secretRequests";
import {
  SecretRequestCard,
  type SecretRequestCardState,
} from "./SecretRequestCard";

export interface SecretRequestApprovalProps {
  ask: PendingAsk;
  busy?: boolean;
  blockedReason?: string | null;
  aside?: ReactNode;
  meta?: string | null;
  onAnswer: (optionId: string) => void | Promise<void>;
}

export function SecretRequestApproval({
  ask,
  busy = false,
  blockedReason = null,
  aside,
  meta = null,
  onAnswer,
}: SecretRequestApprovalProps) {
  const [cardState, setCardState] = useState<SecretRequestCardState>("pending");
  const [validationError, setValidationError] = useState<string | null>(null);

  const requestData = useMemo(() => extractSecretRequestData(ask), [ask]);
  const scopes = useMemo(() => extractSecretRequestScopes(ask), [ask]);

  const handleApprove = useCallback(() => {
    if (!requestData || busy || blockedReason) return;
    setValidationError(null);
    void validateSecretApproval(requestData, scopes).then((result) => {
      if (!result.ok) {
        setValidationError(result.error);
        setCardState("denied");
        return;
      }
      setCardState("approved");
      void onAnswer(resolveSecretRequestOptionId(ask, "approve"));
    });
  }, [requestData, scopes, busy, blockedReason, ask, onAnswer]);

  const handleDeny = useCallback(() => {
    if (!requestData || busy || blockedReason) return;
    setValidationError(null);
    setCardState("denied");
    void onAnswer(resolveSecretRequestOptionId(ask, "deny"));
  }, [requestData, busy, blockedReason, ask, onAnswer]);

  if (!requestData) return null;

  const interactive = !busy && !blockedReason;

  return (
    <div data-testid="secret-request-approval" className="space-y-2">
      <SecretRequestCard
        request={requestData}
        state={cardState}
        busy={busy}
        aside={aside}
        meta={meta}
        scopes={scopes?.requestedScopes}
        onApprove={interactive ? handleApprove : undefined}
        onDeny={interactive ? handleDeny : undefined}
      />
      {blockedReason && (
        <p
          role="status"
          className="rounded-control border border-border-subtle bg-surface-subtle px-3 py-2 text-xs text-muted-foreground"
        >
          {blockedReason}
        </p>
      )}
      {validationError && (
        <p
          role="alert"
          data-testid="secret-request-validation-error"
          className="rounded-control border border-pill-error-border bg-pill-error-bg px-3 py-2 text-xs text-destructive"
        >
          {validationError}
        </p>
      )}
    </div>
  );
}
