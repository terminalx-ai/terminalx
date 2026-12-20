import { useCallback, useEffect, useRef, useState } from "react";
import {
  Bot,
  Check,
  FolderGit2,
  Globe,
  KeyRound,
  Lock,
  Server,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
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
      : `Approval not armed yet (${raw.trim() || "not_armed_yet"}). Wait for the safety delay to finish before approving.`;
  }
  return raw.trim() || "Could not submit MCP gateway decision.";
}

function transportBadgeMeta(transportKind: string): {
  label: string;
  qualifier: string;
  isStdio: boolean;
  protocolBadge: string;
} {
  const kind = transportKind.trim().toLowerCase();
  if (kind === "stdio") {
    return {
      label: "stdio",
      qualifier: "(local process)",
      isStdio: true,
      protocolBadge: "STDIO",
    };
  }
  if (kind === "sse") {
    return {
      label: "SSE",
      qualifier: "(not stdio)",
      isStdio: false,
      protocolBadge: "SSE",
    };
  }
  return {
    label: "Streamable HTTP",
    qualifier: "(not stdio)",
    isStdio: false,
    protocolBadge: "HTTP",
  };
}

function targetSecurityMeta(target: string, isStdio: boolean): {
  label: string;
  protocol: string;
  tone: "ok" | "info" | "warn";
} {
  if (isStdio) {
    return { label: "Local subprocess", protocol: "STDIO", tone: "warn" };
  }
  try {
    const parsed = new URL(target);
    if (parsed.protocol === "https:") {
      return { label: "TLS · Verified HTTPS", protocol: "HTTPS", tone: "ok" };
    }
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
      return { label: "Loopback HTTP", protocol: "HTTP", tone: "info" };
    }
    return { label: "Unencrypted HTTP", protocol: "HTTP", tone: "warn" };
  } catch {
    return { label: "Custom endpoint", protocol: "MCP", tone: "info" };
  }
}

function isElevatedScope(scope: string): boolean {
  return /(write|admin|delete|manage|audit|query|execute|sudo)/i.test(scope);
}

/**
 * Calm Onyx anti-clickjacking approval dialog for pending Shared Loopback MCP
 * Gateway server additions.
 *
 * Enforces the UI side of Rust's `min_arm_ms = 400` anti-clickjacking guard:
 * - `Approve & Add Server` stays disabled until `minArmMs` elapses from modal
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

  const transport = transportBadgeMeta(proposal.transportKind);
  const security = targetSecurityMeta(proposal.target, transport.isStdio);
  const scopes = (proposal.requestedScopes ?? []).filter((s) => s.trim().length > 0);
  const progress = armDurationMs > 0 ? Math.min(1, elapsedMs / armDurationMs) : 1;
  const remainingDisplayMs = Math.max(0, Math.ceil(armDurationMs - elapsedMs));
  const strokeDashoffset = RING_CIRCUMFERENCE * (1 - progress);
  const sourceLabel = proposal.source?.trim() || "Agent proposal";
  const sessionLabel = proposal.requestedBySession?.trim() || "Current workspace session";

  return (
    <Dialog open={open}>
      <DialogContent
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        data-testid="mcp-gateway-approval-modal"
        showClose={false}
        width="max-w-[38.75rem]"
        overlayClassName="bg-black/50 backdrop-blur-[2px]"
        className="overflow-hidden p-0"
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
        {/* Calm Warning Header Strip */}
        <div className="border-b border-hairline bg-veil-card px-6 pb-4 pt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex flex-wrap items-center gap-2">
              <span className="tx-status-pill tx-pill-flat tx-pill-waiting text-3xs font-medium">
                <ShieldAlert aria-hidden className="size-3.5" />
                <span>Approval Required · MCP Allowlist</span>
              </span>
              <span className="inline-flex items-center gap-1 rounded-md bg-veil-raised px-2 py-0.5 text-3xs text-muted-foreground">
                <Bot aria-hidden className="size-3 text-thinking" />
                <span>{sourceLabel}</span>
              </span>
            </div>
            <span className="font-mono text-3xs text-faint">
              Gateway · {gatewayHostLabel}
            </span>
          </div>

          <DialogTitle className="mt-3 text-base font-semibold tracking-tight text-foreground">
            Add upstream MCP server to Shared Gateway?
          </DialogTitle>
          <DialogDescription className="mt-1 text-xs leading-relaxed text-muted-foreground">
            An agent requested connecting a new MCP server. Review its endpoint, transport, and OAuth PKCE scopes before approving.
          </DialogDescription>
        </div>

        {/* Structured Security Details Body */}
        <div className="space-y-3.5 px-6 py-5">
          <div className="divide-y divide-hairline rounded-card border border-hairline bg-card">
            {/* Server Name & Transport */}
            <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-hairline bg-selected">
                  <Server aria-hidden className="size-4 text-accent" />
                </div>
                <div className="min-w-0">
                  <div className="text-3xs font-semibold uppercase tracking-wider text-faint">
                    Server Name
                  </div>
                  <div
                    className="truncate font-mono text-sm font-semibold text-foreground"
                    data-testid="mcp-approval-server-name"
                  >
                    {proposal.name}
                  </div>
                </div>
              </div>
              <div className="shrink-0 text-right">
                <div className="text-3xs font-semibold uppercase tracking-wider text-faint">
                  Transport
                </div>
                <div className="mt-0.5 inline-flex items-center gap-1.5">
                  <span
                    data-testid="mcp-approval-transport"
                    className={cn(
                      "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-2xs font-medium",
                      transport.isStdio
                        ? "border-warning/30 bg-warning/10 text-warning"
                        : "border-accent/30 bg-accent/10 text-accent",
                    )}
                  >
                    {transport.isStdio ? (
                      <Terminal aria-hidden className="size-3" />
                    ) : (
                      <Globe aria-hidden className="size-3" />
                    )}
                    <span>{transport.label}</span>
                  </span>
                  <span className="text-3xs text-faint">{transport.qualifier}</span>
                </div>
              </div>
            </div>

            {/* Target Endpoint URL / Command */}
            <div className="px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-3xs font-semibold uppercase tracking-wider text-faint">
                  {transport.isStdio ? "Target Command" : "Target Endpoint URL"}
                </span>
                <span
                  className={cn(
                    "inline-flex items-center gap-1 text-3xs",
                    security.tone === "ok"
                      ? "text-add"
                      : security.tone === "warn"
                        ? "text-warning"
                        : "text-info",
                  )}
                >
                  {transport.isStdio ? (
                    <Terminal aria-hidden className="size-3" />
                  ) : security.tone === "warn" ? (
                    <ShieldAlert aria-hidden className="size-3" />
                  ) : (
                    <Lock aria-hidden className="size-3" />
                  )}
                  <span>{security.label}</span>
                </span>
              </div>
              <div className="mt-1.5 flex items-center justify-between gap-2 rounded-lg border border-hairline bg-well px-3 py-2 font-mono text-xs text-secondary-foreground">
                <code
                  data-testid="mcp-approval-target"
                  className="max-h-20 min-w-0 flex-1 overflow-y-auto break-all scrollbar-thin"
                >
                  {proposal.target}
                </code>
                <span className="shrink-0 rounded bg-veil-raised px-1.5 py-0.5 text-3xs text-faint">
                  {security.protocol}
                </span>
              </div>
            </div>

            {/* Requested OAuth PKCE Scopes */}
            <div className="px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-3xs font-semibold uppercase tracking-wider text-faint">
                  Requested OAuth PKCE Scopes
                </span>
                <span className="inline-flex items-center gap-1 text-3xs text-info">
                  <KeyRound aria-hidden className="size-3" />
                  <span>Brokered by TerminalX Vault</span>
                </span>
              </div>
              {scopes.length > 0 ? (
                <div
                  className="mt-2 flex flex-wrap items-center gap-1.5"
                  data-testid="mcp-approval-scopes"
                >
                  {scopes.map((scope) => {
                    const elevated = isElevatedScope(scope);
                    return (
                      <span
                        key={scope}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-2xs",
                          elevated
                            ? "border-warning/30 bg-warning/10 text-warning"
                            : "border-hairline bg-veil-raised text-secondary-foreground",
                        )}
                      >
                        <span
                          aria-hidden
                          className={cn(
                            "size-1.5 rounded-full",
                            elevated ? "bg-warning" : "bg-info",
                          )}
                        />
                        <span>{scope}</span>
                      </span>
                    );
                  })}
                </div>
              ) : (
                <p className="mt-1.5 text-2xs text-muted-foreground" data-testid="mcp-approval-scopes">
                  {transport.isStdio
                    ? "Local stdio command — no OAuth PKCE scopes requested."
                    : "Standard OAuth PKCE discovery via TerminalX Vault on first connect."}
                </p>
              )}
              <p className="mt-2 text-3xs text-faint">
                Tokens stay inside the local loopback gateway. Agents receive tool outputs only — never raw OAuth credentials.
              </p>
            </div>

            {/* Initiating Session & Agent */}
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <div className="text-3xs font-semibold uppercase tracking-wider text-faint">
                  Initiating Session / Agent
                </div>
                <div className="mt-1 flex items-center gap-2 text-xs text-secondary-foreground">
                  <FolderGit2 aria-hidden className="size-3.5 shrink-0 text-faint" />
                  <span
                    className="truncate font-mono text-xs text-foreground"
                    data-testid="mcp-approval-session"
                  >
                    {sessionLabel}
                  </span>
                </div>
              </div>
              <div className="inline-flex items-center gap-1.5 rounded-md border border-hairline bg-selected px-2.5 py-1 text-2xs text-secondary-foreground">
                <Sparkles aria-hidden className="size-3 text-thinking" />
                <span>{sourceLabel}</span>
              </div>
            </div>
          </div>

          {/* Anti-Clickjacking Protection Notice */}
          <div
            data-testid="mcp-approval-return-notice"
            className="flex items-center justify-between gap-3 rounded-lg border border-hairline bg-veil-card px-3.5 py-2.5"
          >
            <div className="flex items-center gap-2 text-2xs text-muted-foreground">
              <ShieldCheck aria-hidden className="size-3.5 shrink-0 text-info" />
              <span>Return disabled to prevent accidental approval while typing in a terminal or composer.</span>
            </div>
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded border border-hairline bg-veil-raised px-1.5 py-0.5 font-mono text-3xs text-faint line-through"
              title="Return key disabled"
            >
              ↵ Return
            </span>
          </div>

          {error && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 px-3.5 py-2.5 text-xs text-destructive"
            >
              <ShieldAlert aria-hidden className="mt-0.5 size-3.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{error}</span>
            </div>
          )}
        </div>

        {/* Footer Actions with 400 ms Arming Ring */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-hairline bg-surface-subtle px-6 py-4">
          <div className="flex items-center gap-2 text-2xs text-faint">
            <span aria-hidden className="size-1.5 rounded-full bg-warning" />
            <span>
              Agent waits until you decide
              {pendingCount > 1 ? ` · ${pendingCount} pending` : ""}
            </span>
          </div>

          <div className="flex items-center gap-2.5">
            <Button
              type="button"
              variant="outline"
              size="default"
              disabled={submitting}
              onClick={() => void handleDecide("reject")}
              className="rounded-lg text-secondary-foreground"
            >
              <span>Deny</span>
              <Kbd className="ml-1 h-4 min-w-4 text-3xs">Esc</Kbd>
            </Button>

            <Button
              type="button"
              variant="accent"
              size="default"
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
              className="rounded-lg"
            >
              <span
                className="relative flex size-4 shrink-0 items-center justify-center"
                title={
                  armed
                    ? "Approval armed"
                    : `${armDurationMs} ms anti-clickjacking arming delay`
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
              <span>Approve &amp; Add Server</span>
              {!armed && (
                <span
                  data-testid="mcp-approval-arming-countdown"
                  className="rounded bg-black/15 px-1.5 py-0.5 font-mono text-3xs tabular-nums text-current"
                >
                  {Math.max(1, remainingDisplayMs)}ms
                </span>
              )}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
