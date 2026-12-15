/**
 * Live Chat Approval Wrapper for `SecretRequestCard` (PRO-619).
 *
 * Bridges a pending `secret_request` ask in `Chat` / `RecoveryBanner` to
 * `parse_op_secret_ref` & `evaluate_dpop_scope_narrowing` before answering
 * the underlying permission request. Never exposes raw secret values.
 *
 * Preview: nothing passes an approved secret to an agent's command yet, so the
 * card says so, and the value 1Password returned is discarded at once rather
 * than kept unused in memory.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { PendingAsk } from "@/lib/transcript";
import { Button } from "@/components/ui/button";
import {
  extractSecretRequestData,
  extractSecretRequestScopes,
  invokeRevokeSecretHandle,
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
  const [attemptKey, setAttemptKey] = useState(0);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [resolvedHandle, setResolvedHandle] = useState<ResolvedSecretHandleMetadata | null>(null);

  const mountedRef = useRef(true);
  const answeredRef = useRef(false);
  const latestHandleIdRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (!answeredRef.current && latestHandleIdRef.current) {
        const orphanHandleId = latestHandleIdRef.current;
        latestHandleIdRef.current = null;
        void invokeRevokeSecretHandle(orphanHandleId).catch(() => {});
      }
    };
  }, []);

  const requestData = useMemo(() => extractSecretRequestData(ask), [ask]);
  const scopes = useMemo(() => extractSecretRequestScopes(ask), [ask]);

  const handleApprove = useCallback(() => {
    if (!requestData || busy || resolving || blockedReason) return;
    setValidationError(null);
    setResolving(true);
    void validateSecretApproval(requestData, scopes)
      .then((result) => {
        if (!mountedRef.current) {
          if (result.ok) {
            void invokeRevokeSecretHandle(result.resolvedHandle.handleId).catch(() => {});
          }
          return;
        }
        if (!result.ok) {
          setValidationError(result.error);
          setResolvedHandle(null);
          latestHandleIdRef.current = null;
          // Stay pending and bump attemptKey so the operator can retry after unlocking
          // 1Password OR click Deny to unblock the agent.
          setCardState("pending");
          setAttemptKey((n) => n + 1);
          return;
        }
        // Nothing consumes the handle yet: discard the value now.
        void invokeRevokeSecretHandle(result.resolvedHandle.handleId).catch(() => {});
        latestHandleIdRef.current = null;
        setResolvedHandle(result.resolvedHandle);
        setCardState("approved");
        answeredRef.current = true;
        void onAnswer(resolveSecretRequestOptionId(ask, "approve"));
      })
      .finally(() => {
        if (mountedRef.current) {
          setResolving(false);
        }
      });
  }, [requestData, scopes, busy, resolving, blockedReason, ask, onAnswer]);

  const handleDeny = useCallback(() => {
    if (!requestData || busy || resolving || blockedReason) return;
    setValidationError(null);
    if (latestHandleIdRef.current) {
      const handleId = latestHandleIdRef.current;
      latestHandleIdRef.current = null;
      void invokeRevokeSecretHandle(handleId).catch(() => {});
    }
    setResolvedHandle(null);
    setCardState("denied");
    answeredRef.current = true;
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
        attemptKey={attemptKey}
        onApprove={interactive ? handleApprove : undefined}
        onDeny={interactive ? handleDeny : undefined}
      />
      {cardState === "approved" && resolvedHandle && (
        <p
          role="status"
          data-testid="secret-request-handle-status"
          className="rounded-control border border-border-subtle bg-surface-subtle px-3 py-1.5 text-xs text-muted-foreground"
        >
          Checked with {providerLabel}.{" "}
          <span className="font-mono">{resolvedHandle.envVar}</span> was not passed to the agent&apos;s
          command: secret injection isn&apos;t active yet (preview). The value was discarded and never
          entered the chat.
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
        <div
          role="alert"
          data-testid="secret-request-validation-error"
          className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-pill-error-border bg-pill-error-bg px-3 py-2 text-xs text-destructive"
        >
          <span className="min-w-0 flex-1">{validationError}</span>
          {cardState === "pending" && interactive && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="secret-request-retry"
              onClick={handleApprove}
              className="shrink-0"
            >
              Retry
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
