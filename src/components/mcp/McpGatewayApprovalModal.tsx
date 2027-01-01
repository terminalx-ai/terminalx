import { useCallback, useEffect, useRef, useState } from "react";
import { Check } from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Facts, Notice } from "@/components/ui/page";
import { Kbd } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import {
  DEFAULT_MCP_GATEWAY_MIN_ARM_MS,
  decideMcpGatewayAddition,
  getMcpGatewayStaleProposalErrorCode,
  isMcpGatewayNotArmedError,
  type McpGatewayStaleProposalErrorCode,
  type PendingMcpAdditionView,
} from "@/lib/mcpGateway";

const RING_RADIUS = 7;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const ARMING_TICK_MS = 25;

export interface McpGatewayApprovalModalProps {
  open: boolean;
  proposal: PendingMcpAdditionView | null;
  gatewayHostLabel?: string;
  pendingCount?: number;
  onResolved?: (resolved: PendingMcpAdditionView, decision: "approve" | "reject") => void;
  onStaleProposal?: (approvalId: string, code: McpGatewayStaleProposalErrorCode) => void;
  onDecide?: (approvalId: string, decision: "approve" | "reject") => Promise<PendingMcpAdditionView>;
}

function formatDecisionError(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : String(err);
  if (isMcpGatewayNotArmedError(err)) {
    return /arming|armed/i.test(raw) && !/^not_armed_yet$/i.test(raw.trim())
      ? raw
      : `Approval not armed yet (${raw.trim() || "not_armed_yet"}). Wait a moment before approving.`;
  }
  return raw.trim() || "Could not submit MCP gateway decision.";
}

/** How the server is reached, and whether that is something to look at twice. */
function connectionOf(target: string, transportKind: string): { local: boolean; transport: string; words: string; careful: boolean } {
  const kind = transportKind.trim().toLowerCase();
  if (kind === "stdio") return { local: true, transport: "stdio", words: "Starts a program on this computer", careful: true };
  const transport = kind === "sse" ? "SSE" : "Streamable HTTP";
  try {
    const url = new URL(target);
    if (url.protocol === "https:") return { local: false, transport, words: "Over the network, encrypted", careful: false };
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1") return { local: false, transport, words: "A server on this computer", careful: false };
    return { local: false, transport, words: "Over the network, not encrypted", careful: true };
  } catch {
    return { local: false, transport, words: "An address of its own kind", careful: true };
  }
}

function isElevatedScope(scope: string): boolean {
  return /(write|admin|delete|manage|audit|query|execute|sudo)/i.test(scope);
}

/**
 * Calm anti-clickjacking approval dialog for pending Shared Loopback MCP
 * Gateway server additions.
 *
 * Enforces the UI side of Rust's `min_arm_ms = 400` anti-clickjacking guard:
 * - `Add server` stays disabled until `minArmMs` elapses from modal
 *   display, displaying a subtle radial arming ring.
 * - `Enter` / `Return` is explicitly disabled so typing or key mashing cannot
 *   accidentally approve a newly mounted modal.
 * - `Deny` and `Escape` reject immediately at `0 ms`.
 */
export function McpGatewayApprovalModal({
  open,
  proposal,
  gatewayHostLabel = "127.0.0.1",
  pendingCount = 1,
  onResolved,
  onStaleProposal,
  onDecide = decideMcpGatewayAddition,
}: McpGatewayApprovalModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const submittingRef = useRef(false);
  const armedRef = useRef(false);

  const armDurationMs = proposal
    ? Math.max(
        proposal.minArmMs || DEFAULT_MCP_GATEWAY_MIN_ARM_MS,
        proposal.remainingArmMs || 0,
        DEFAULT_MCP_GATEWAY_MIN_ARM_MS,
      )
    : DEFAULT_MCP_GATEWAY_MIN_ARM_MS;

  const [armed, setArmed] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const proposalId = proposal?.approvalId ?? null;

  useEffect(() => {
    armedRef.current = armed;
  }, [armed]);

  useEffect(() => {
    if (!open || !proposalId) {
      armedRef.current = false;
      setArmed(false);
      setElapsedMs(0);
      setError(null);
      setSubmitting(false);
      submittingRef.current = false;
      return;
    }

    armedRef.current = false;
    setArmed(false);
    setElapsedMs(0);
    setError(null);
    setSubmitting(false);
    submittingRef.current = false;

    const startedAt = Date.now();
    const tick = window.setInterval(() => {
      const nextElapsed = Math.min(armDurationMs, Date.now() - startedAt);
      setElapsedMs(nextElapsed);
    }, ARMING_TICK_MS);

    const armTimer = window.setTimeout(() => {
      window.clearInterval(tick);
      armedRef.current = true;
      setElapsedMs(armDurationMs);
      setArmed(true);
    }, armDurationMs);

    return () => {
      window.clearInterval(tick);
      window.clearTimeout(armTimer);
    };
  }, [open, proposalId, armDurationMs]);

  const handleDecide = useCallback(
    async (decision: "approve" | "reject") => {
      if (!proposal || submittingRef.current) return;
      if (decision === "approve" && !armedRef.current) return;

      submittingRef.current = true;
      setSubmitting(true);
      setError(null);
      try {
        const result = await onDecide(proposal.approvalId, decision);
        onResolved?.(result, decision);
      } catch (err: unknown) {
        const staleCode = getMcpGatewayStaleProposalErrorCode(err);
        if (staleCode) {
          if (onStaleProposal) {
            onStaleProposal(proposal.approvalId, staleCode);
          } else if (onResolved) {
            const syntheticStatus =
              staleCode === "proposal_expired"
                ? "expired"
                : decision === "approve"
                  ? "approved"
                  : "rejected";
            onResolved({ ...proposal, status: syntheticStatus }, decision);
          }
          return;
        }
        setError(formatDecisionError(err));
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [proposal, onDecide, onResolved, onStaleProposal],
  );

  // Global capture listener while open:
  // - Return/Enter NEVER approves (even after armed or with modifiers).
  // - Escape immediately rejects at 0 ms.
  useEffect(() => {
    if (!open || !proposal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) return;
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        void handleDecide("reject");
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, proposal, handleDecide]);

  if (!open || !proposal) return null;

  const connection = connectionOf(proposal.target, proposal.transportKind);
  const scopes = (proposal.requestedScopes ?? []).filter((s) => s.trim().length > 0);
  const progress = armDurationMs > 0 ? Math.min(1, elapsedMs / armDurationMs) : 1;
  const strokeDashoffset = RING_CIRCUMFERENCE * (1 - progress);
  const sourceLabel = proposal.source?.trim() || "An agent";
  const sessionLabel = proposal.requestedBySession?.trim() || "the current session";

  return (
    <Dialog open={open}>
      <DialogContent
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        data-testid="mcp-gateway-approval-modal"
        showClose={false}
        width="max-w-[34rem]"
        tabIndex={-1}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          dialogRef.current?.focus();
        }}
        onPointerDownOutside={(event) => {
          event.preventDefault();
        }}
        onInteractOutside={(event) => {
          event.preventDefault();
        }}
        onEscapeKeyDown={(event) => {
          event.preventDefault();
          void handleDecide("reject");
        }}
        onKeyDownCapture={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            event.stopPropagation();
          }
        }}
      >
        <div>
          <DialogTitle className="text-heading font-semibold text-foreground">
            Let agents use <span data-testid="mcp-approval-server-name" className="break-all">{proposal.name}</span>?
          </DialogTitle>
          <DialogDescription className="mt-1 text-body text-muted-foreground">
            {sourceLabel} asked for this MCP server in <span data-testid="mcp-approval-session" className="break-all text-foreground">{sessionLabel}</span>. Once added, every agent that goes through the gateway at {gatewayHostLabel} can use it.
          </DialogDescription>
        </div>

        <div className="mt-4 flex flex-col gap-4">
          <div>
            <p className="mb-1.5 text-support text-muted-foreground">{connection.local ? "Command it runs" : "Address"}</p>
            <code data-testid="mcp-approval-target" className="tx-notice block max-h-28 overflow-y-auto break-all rounded-xl px-3.5 py-2.5 font-mono text-code text-foreground scrollbar-thin">{proposal.target}</code>
          </div>
          <Facts
            facts={[
              { label: "Connection", value: <span data-testid="mcp-approval-transport" className={connection.careful ? "text-warning" : undefined}>{connection.words} ({connection.transport})</span> },
              {
                label: "May do",
                value: (
                  <span data-testid="mcp-approval-scopes">
                    {scopes.length > 0 ? (
                      <span className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-code leading-5">
                        {scopes.map((scope) => <span key={scope} title={isElevatedScope(scope) ? "This can change or read a lot" : undefined} className={cn("break-all", isElevatedScope(scope) && "text-warning")}>{scope}</span>)}
                      </span>
                    ) : connection.local ? "Whatever that program does. It asks for no permissions of its own." : "What it asks for when it is first signed in to."}
                  </span>
                ),
              },
            ]}
          />
          <p data-testid="mcp-approval-return-notice" className="text-support text-muted-foreground">
            Its sign-in stays with TerminalX; agents only get what the tools answer. Return does nothing here, so typing cannot approve it by accident.
          </p>
          {error && <Notice tone="failed"><span className="break-words text-foreground">{error}</span></Notice>}
        </div>

        <div className="mt-6 flex flex-wrap items-center justify-between gap-3">
          <p className="text-support text-faint">The agent waits for you{pendingCount > 1 ? `, and ${pendingCount - 1} more after this` : ""}.</p>
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={submitting}
              onClick={() => void handleDecide("reject")}
            >
              <span>Deny</span>
              <Kbd>Esc</Kbd>
            </Button>

            <Button
              type="button"
              variant="accent"
              disabled={!armed || submitting}
              data-armed={armed ? "true" : "false"}
              data-testid="mcp-approval-confirm-button"
              onClick={() => void handleDecide("approve")}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                }
              }}
            >
              <span
                className="relative flex size-4 shrink-0 items-center justify-center"
                title={
                  armed
                    ? undefined
                    : "In a moment, so that a stray click cannot approve it"
                }
              >
                {armed ? (
                  <Check aria-hidden className="size-3.5" />
                ) : (
                  <svg
                    className="size-4 -rotate-90"
                    viewBox="0 0 18 18"
                    fill="none"
                    aria-hidden="true"
                    data-testid="mcp-approval-arming-ring"
                  >
                    <circle
                      cx="9"
                      cy="9"
                      r={RING_RADIUS}
                      stroke="currentColor"
                      strokeOpacity={0.28}
                      strokeWidth="2"
                    />
                    <circle
                      cx="9"
                      cy="9"
                      r={RING_RADIUS}
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeDasharray={RING_CIRCUMFERENCE}
                      strokeDashoffset={strokeDashoffset}
                    />
                  </svg>
                )}
              </span>
              <span>Add server</span>
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
