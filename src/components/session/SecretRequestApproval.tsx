/**
 * Live Chat Approval Wrapper for `SecretRequestCard` (PRO-619).
 *
 * Bridges a pending `secret_request` ask in `Chat` / `RecoveryBanner` to
 * `parse_op_secret_ref`, `evaluate_dpop_scope_narrowing`, and
 * `resolve_approved_secret_env`, then hands only the opaque `handleId` (never
 * the raw secret) to the backend permission response so the authorized child
 * process receives the zeroized env var with automatic output scrubbing.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { PermissionAnswerOutcome } from "@/lib/agentEvents";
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
  onAnswer: (
    optionId: string,
    secretHandleId?: string,
  ) => void | Promise<void | PermissionAnswerOutcome>;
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
  const [closedElsewhere, setClosedElsewhere] = useState(false);
  const [attemptKey, setAttemptKey] = useState(0);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [resolvedHandle, setResolvedHandle] = useState<ResolvedSecretHandleMetadata | null>(null);

  const mountedRef = useRef(true);
  const answeredRef = useRef(false);
  const inFlightHandoverRef = useRef(false);
  const latestHandleIdRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Do not revoke a handle whose permission response is already in flight:
      // the backend may have accepted it and emitted `permission_decided`
      // (which unmounts this card) before the IPC promise resolves. Its
      // settlement handler decides whether ownership transferred or needs revoke.
      if (!answeredRef.current && !inFlightHandoverRef.current && latestHandleIdRef.current) {
        const orphanHandleId = latestHandleIdRef.current;
        latestHandleIdRef.current = null;
        void invokeRevokeSecretHandle(orphanHandleId).catch(() => {});
      }
    };
  }, []);

  const requestData = useMemo(() => extractSecretRequestData(ask), [ask]);
  const scopes = useMemo(() => extractSecretRequestScopes(ask), [ask]);

  const handleApprove = useCallback(() => {
    if (!requestData || busy || resolving || blockedReason || closedElsewhere) return;
    setValidationError(null);
    setResolving(true);
    void validateSecretApproval(requestData, scopes)
      .then(async (result) => {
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
        const handleId = result.resolvedHandle.handleId;
        latestHandleIdRef.current = handleId;
        inFlightHandoverRef.current = true;
        try {
          const outcome = await onAnswer(resolveSecretRequestOptionId(ask, "approve"), handleId);
          inFlightHandoverRef.current = false;
          latestHandleIdRef.current = null;
          if (outcome === "already_answered" || outcome === "sending") {
            // Permission delivery did not transfer ownership to the backend:
            // immediately revoke our duplicate/untransferred handle.
            void invokeRevokeSecretHandle(handleId).catch(() => {});
            if (outcome === "already_answered") {
              answeredRef.current = true;
              if (mountedRef.current) {
                setClosedElsewhere(true);
                setResolvedHandle(null);
                setCardState("pending");
                setValidationError("This secret request was already answered or is no longer open.");
              }
            } else if (mountedRef.current) {
              setResolvedHandle(null);
              setCardState("pending");
              setValidationError("An approval for this secret request is already in progress.");
              setAttemptKey((n) => n + 1);
            }
            return;
          }
          // Ownership of `handleId` has transferred to the backend session/runtime.
          answeredRef.current = true;
          if (mountedRef.current) {
            setResolvedHandle(result.resolvedHandle);
            setCardState("approved");
          }
        } catch (error) {
          // Permission delivery failed: immediately revoke the orphaned handle.
          inFlightHandoverRef.current = false;
          latestHandleIdRef.current = null;
          void invokeRevokeSecretHandle(handleId).catch(() => {});
          if (mountedRef.current) {
            setValidationError(
              typeof error === "string"
                ? error
                : error instanceof Error
                  ? error.message
                  : "Failed to bind secret handle to the session.",
            );
            setResolvedHandle(null);
            setCardState("pending");
            setAttemptKey((n) => n + 1);
          }
        }
      })
      .finally(() => {
        if (mountedRef.current) {
          setResolving(false);
        }
      });
  }, [requestData, scopes, busy, resolving, blockedReason, closedElsewhere, ask, onAnswer]);

  const handleDeny = useCallback(() => {
    if (!requestData || busy || resolving || blockedReason || closedElsewhere) return;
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
  }, [requestData, busy, resolving, blockedReason, closedElsewhere, ask, onAnswer]);

  if (!requestData) return null;

  const effectiveBusy = busy || resolving;
  const interactive = !effectiveBusy && !blockedReason && !closedElsewhere;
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
          Authorized via {providerLabel}.{" "}
          <span className="font-mono">{resolvedHandle.envVar}</span> is bound to isolated child-env
          handle <span className="font-mono">{resolvedHandle.handleId}</span> with automatic{" "}
          <span className="font-mono">[REDACTED]</span> output scrubbing and never enters chat or
          agent context.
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
