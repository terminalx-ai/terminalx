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
  type ResolvedSecretHandleMetadata,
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
  const [resolving, setResolving] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [resolvedHandle, setResolvedHandle] = useState<ResolvedSecretHandleMetadata | null>(null);

  const requestData = useMemo(() => extractSecretRequestData(ask), [ask]);
  const scopes = useMemo(() => extractSecretRequestScopes(ask), [ask]);

  const handleApprove = useCallback(() => {
    if (!requestData || busy || resolving || blockedReason) return;
    setValidationError(null);
    setResolving(true);
    void validateSecretApproval(requestData, scopes)
      .then((result) => {
        if (!result.ok) {
          setValidationError(result.error);
          setResolvedHandle(null);
          setCardState("denied");
          return;
        }
        setResolvedHandle(result.resolvedHandle ?? null);
        setCardState("approved");
        void onAnswer(resolveSecretRequestOptionId(ask, "approve"));
      })
      .finally(() => {
        setResolving(false);
      });
  }, [requestData, scopes, busy, resolving, blockedReason, ask, onAnswer]);

  const handleDeny = useCallback(() => {
    if (!requestData || busy || resolving || blockedReason) return;
    setValidationError(null);
    setResolvedHandle(null);
    setCardState("denied");
    void onAnswer(resolveSecretRequestOptionId(ask, "deny"));
  }, [requestData, busy, resolving, blockedReason, ask, onAnswer]);

  if (!requestData) return null;

  const effectiveBusy = busy || resolving;
  const interactive = !effectiveBusy && !blockedReason;
  const providerLabel =
    resolvedHandle?.provider === "1password-connect"
      ? "1Password Connect"
      : resolvedHandle?.provider === "1password-cli"
        ? "1Password CLI"
        : resolvedHandle?.provider ?? "1Password";

  return (
    <div data-testid="secret-request-approval" className="space-y-2">
      <SecretRequestCard
        request={requestData}
        state={cardState}
        busy={effectiveBusy}
        aside={aside}
        meta={meta}
        scopes={scopes?.requestedScopes}
        onApprove={interactive ? handleApprove : undefined}
        onDeny={interactive ? handleDeny : undefined}
      />
      {cardState === "approved" && resolvedHandle && (
        <p
          role="status"
          data-testid="secret-request-handle-status"
          className="rounded-control border border-pill-success-border bg-pill-success-bg px-3 py-1.5 text-xs text-pill-success-fg"
        >
          Bound to isolated child-process env <span className="font-mono">{resolvedHandle.envVar}</span> via {providerLabel} (handle <span className="font-mono">{resolvedHandle.handleId}</span>) — raw value never entered chat or UI.
        </p>
      )}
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
