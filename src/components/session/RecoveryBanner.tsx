import { useEffect, useState } from "react";
import type { RecoveryKind } from "@/types/events";
import { recoveryOffer } from "@/lib/recovery";
import type { PendingAsk } from "@/lib/transcript";
import { PermissionCard, QuestionCard } from "@/components/chat/AskCards";
import { PlanCard } from "@/components/chat/PlanCard";
import { SecretRequestApproval } from "./SecretRequestApproval";
import type { PermissionAnswerOutcome } from "@/lib/agentEvents";
import { isSecretRequestAsk } from "@/lib/secretRequests";
import { Button } from "@/components/ui/button";
import { Clock, Shrink } from "@/icons";
import { OnyxSelect } from "@/components/ui/select";
import type { ModelInfo } from "@/lib/api";
import { modelOptionText } from "@/lib/models";
import { formatResetCountdown, useCountdownNow } from "@/lib/statusTime";
import {
  formatAutoResumeCountdown,
  isAutoResumePending,
  type AutoResumeControls,
} from "@/lib/sessionAutoResume";
import { inputOf, type ActionInput } from "@/lib/recoveryReports";
import type { AgentAccount } from "@/lib/agentAccounts";
import { cloudAgentLabel } from "@/lib/cloudAgentLabel";
import { OrgLimitActions, orgLimitHint, usageLimitCardText, type OrgLimit } from "./OrgUsageLimitCard";
import { InlineSignInAction, type InlineSignInState } from "./InlineSignInAction";

/** The plan window a refused request ran out of, and when it refills. */
export type UsageLimit = { status?: string; resetsAt?: number; window?: string };

const WINDOW_NAMES: Record<string, string> = { five_hour: "5-hour limit", seven_day: "Weekly limit" };

/** "Weekly limit · resets Sat 11 Oct, 11:00 pm (in 23h 5m)", or as much of it as is known. */
export function usageLimitText(limit: UsageLimit, now: number): string | null {
  const name = WINDOW_NAMES[limit.window ?? ""] ?? "Usage limit";
  if (limit.resetsAt == null) return null;
  const when = new Date(limit.resetsAt).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" });
  const countdown = formatResetCountdown(limit.resetsAt, now, "");
  return `${name} · resets ${when}${countdown === "now" ? " (now)" : countdown ? ` (in ${countdown})` : ""}`;
}

export function RecoveryBanner({ placement = "top", transcriptFailure, kind, limit = null, waiting, native = false, asks, busy, answering = false, answerBlockedReason = null, askDetail = true, models, onOpenModels, onPermission, onQuestions, onRetry, onStop, onCompact, onContinue, onSendContinue, onSignIn, signInPending = false, signInDisabledReason = null, inlineSignIn = null, onResend, onOpenTerminal, onPressed, accounts = null, orgLimit = null, autoResume = null }: {
  /** Above the composer in the chat, or across the top of a terminal. */
  placement?: "top" | "composer";
  transcriptFailure?: string | null;
  kind: RecoveryKind | null;
  /** A native Codex tab (#644), which has no terminal to check until it is moved to one. */
  native?: boolean;
  /** When the plan's usage limit is what stopped the turn: which window, and when it resets. */
  limit?: UsageLimit | null;
  waiting: boolean;
  asks: PendingAsk[];
  busy: boolean;
  answering?: boolean;
  /** Set when this reader may not answer requests (a shared cloud workspace's non-approver, PRO-30). */
  answerBlockedReason?: string | null;
  /** Quote the full command, file or tool for local and shared-workspace requests. */
  askDetail?: boolean;
  models: ModelInfo[];
  onOpenModels?: () => void;
  onPermission: (
    id: string,
    option: string,
    message?: string,
    secretHandleId?: string,
  ) => void | Promise<void | PermissionAnswerOutcome>;
  onQuestions: (id: string, answers: Record<string, string>) => void | Promise<void>;
  onRetry: (model?: string) => void;
  onStop: () => void;
  /** Compact the conversation in place (e.g. context_limit or invalid_request HTTP 400). */
  onCompact?: () => void;
  /** Continue in a new session, from a summary of this one. */
  /** Absent where a new session cannot be opened from here (a runtime without the handoff). */
  onContinue?: () => void;
  /** Send "continue" in this same conversation, with no stop first. */
  onSendContinue?: () => void;
  /** Signed out: sign the agent in again natively without opening a terminal (PRO-610). */
  onSignIn?: () => void;
  /** One login is open; successful authentication will retry the interrupted turn. */
  signInPending?: boolean;
  /** Why local sign-in cannot start right now (e.g. removed worktree, gate, pending request). */
  signInDisabledReason?: string | null;
  /** Live headless OAuth / device-code state rendered inline with copyable URL (PRO-610). */
  inlineSignIn?: InlineSignInState | null;
  /** Unsent: send the last prompt the agent never received again, as it was sent. */
  onResend?: () => void;
  /** Open the live terminal when recovery advises checking it (`delivery_unconfirmed`, `permission_expired`). */
  onOpenTerminal?: () => void;
  /** How a control here was pressed, told before its handler runs, for the tab's recovery incidents (#815). */
  onPressed?: (input: ActionInput) => void;
  /**
   * The agent's other accounts to continue on (#980): at a usage limit, those
   * whose windows have room; signed out, every other signed-in one. Each is
   * "Continue with <label>", the person's click; none with one account.
   */
  accounts?: { choices: AgentAccount[]; switching: string | null; error?: string | null; onSwitch: (account: AgentAccount) => void } | null;
  /**
   * The usage limit is the organization's agent login's (PRO-200, design
   * 17.13): an admin has to act. The card says so, with "Switch to <other
   * agent>" and "Copy request" ahead of its usual actions.
   */
  orgLimit?: OrgLimit | null;
  /** Automatic usage-limit resume timer state and controls (Cancel / Snooze / Switch account). */
  autoResume?: AutoResumeControls | null;
}) {
  // A button pressed with a key fires a click with no count; a choice made in the model list is not told how.
  const pressed = (run: () => void) => (event: { detail?: number }) => {
    onPressed?.(inputOf(event));
    run();
  };
  const [selectedModel, setSelectedModel] = useState("");
  useEffect(() => {
    setSelectedModel("");
  }, [kind]);
  const now = useCountdownNow([kind === "usage_limit" ? limit?.resetsAt ?? null : null]);
  // A limit's timer under a limit, and a lost connection's under that: one left from before says nothing of this.
  const autoResumeHere = kind === "usage_limit" ? !autoResume?.entry.cutOff : kind === "disconnected" && autoResume?.entry.cutOff?.cause === "disconnected";
  const autoResumePending = autoResumeHere && isAutoResumePending(autoResume?.entry);
  const [autoResumeNow, setAutoResumeNow] = useState(() => Date.now());
  useEffect(() => {
    if (!autoResumePending) return;
    setAutoResumeNow(Date.now());
    const id = window.setInterval(() => setAutoResumeNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [autoResumePending, autoResume?.entry.resumeAtMs]);
  if (!kind && !waiting) return null;
  const reset = kind === "usage_limit" && limit ? usageLimitText(limit, now) : null;
  const limitReset = kind === "usage_limit" && limit?.resetsAt != null && limit.resetsAt <= now;
  const showAutoResumeChip =
    autoResumeHere &&
    !!autoResume &&
    (isAutoResumePending(autoResume.entry) ||
      autoResume.entry.status === "dispatching" ||
      autoResume.entry.status === "exhausted");
  const autoResumeCountdown =
    showAutoResumeChip && isAutoResumePending(autoResume!.entry)
      ? formatAutoResumeCountdown(autoResume!.entry.resumeAtMs, autoResumeNow)
      : null;
  const offer = recoveryOffer(kind, { asks: asks.length, limitReset, canResend: !!onResend, canSendContinue: !!onSendContinue, canSignIn: !!onSignIn, native });
  const org = kind === "usage_limit" && orgLimit ? orgLimit : null;
  const orgText = org ? usageLimitCardText({
    agent: cloudAgentLabel(org.harness),
    organization: org.organization,
    // Past the reset there is no "until": the limit has reset, and Retry is offered.
    resetsAt: limit?.resetsAt != null && limit.resetsAt > now ? limit.resetsAt : null,
    who: org.who,
  }) : null;
  const orgHint = org ? orgLimitHint(org) : null;
  // Only a request to answer: the request's own card says it all, with stopping in its action bar.
  if (!kind && asks.length) {
    const stop = <Button size="sm" variant="ghost" className="text-muted-foreground" disabled={busy} onClick={pressed(onStop)}>Stop session</Button>;
    return <section aria-label="Session recovery" className={placement === "composer"
      ? "mx-auto mb-2 flex max-h-[60vh] w-full max-w-[var(--conversation-max-width,780px)] shrink-0 flex-col gap-2.5 overflow-auto px-6 @max-[520px]:px-3.5"
      : "flex max-h-[50vh] shrink-0 flex-col gap-2.5 overflow-auto border-b border-border-subtle p-3.5"}>
      {asks.map((ask, i) => {
        const aside = i === asks.length - 1 ? stop : null;
        return <div key={ask.requestId}>{ask.kind === "permission" && ask.toolName === "ExitPlanMode"
          ? <PlanCard ask={ask} busy={busy || answering} blockedReason={answerBlockedReason} aside={aside} onAnswer={(option, msg) => onPermission(ask.requestId, option, msg)} />
          : isSecretRequestAsk(ask)
          ? <SecretRequestApproval ask={ask} busy={busy || answering} blockedReason={answerBlockedReason} aside={aside} onAnswer={(option, secretHandleId) => (secretHandleId !== undefined ? onPermission(ask.requestId, option, undefined, secretHandleId) : onPermission(ask.requestId, option))} />
          : ask.kind === "permission"
          ? <PermissionCard ask={ask} busy={busy || answering} blockedReason={answerBlockedReason} showDetail={askDetail} aside={aside} onAnswer={option => void onPermission(ask.requestId, option)} />
          : <QuestionCard ask={ask} busy={busy || answering} blockedReason={answerBlockedReason} aside={aside} onAnswer={answers => onQuestions(ask.requestId, answers)} />}</div>;
      })}
    </section>;
  }
  // Above the composer it floats over the transcript's foot, so its ground is solid (the warning tint mixed into the
  // chat's own colour, not laid over what scrolls behind), and it is exactly as wide as the composer under it.
  const message = signInPending && kind === "signed_out" && !inlineSignIn
    ? "Finish signing in to continue. After sign-in is verified, the interrupted turn will retry once."
    : offer.message;
  const card = (
    <section aria-label="Session recovery" className={placement === "composer"
      ? "max-h-[50vh] overflow-auto rounded-panel border border-pill-waiting-border px-4 py-3.5 text-xs shadow-elevated"
      : "max-h-[50vh] shrink-0 overflow-auto border-b border-pill-waiting-border px-4 py-3 text-xs"}>
    <p className="text-sm font-medium leading-snug text-foreground">{orgText?.title ?? offer.title}</p>
    {(orgText || message !== transcriptFailure) && <p className="mt-1 leading-relaxed text-foreground/90" data-testid={org ? "org-usage-limit" : undefined}>{orgText ? orgText.body : message}</p>}
    {reset && !org && <p className="mt-1.5 text-muted-foreground" data-testid="usage-limit-reset">{reset}</p>}
    {showAutoResumeChip && autoResume && (
      <div
        role="status"
        data-testid="auto-resume-countdown-chip"
        className="mt-2 flex flex-wrap items-center gap-2 rounded-control border border-border-control bg-popover px-2.5 py-2 text-xs text-foreground"
      >
        <span className="inline-flex items-center gap-1.5 font-medium tabular-nums">
          <Clock aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          {autoResume.entry.status === "dispatching"
            ? "Auto-resuming now…"
            : autoResume.entry.status === "exhausted"
              ? `Auto-resume limit reached (${autoResume.entry.attemptsUsed}/${autoResume.entry.maxAttempts})`
              : autoResume.entry.status === "snoozed"
                ? `Snoozed · auto-resuming in ${autoResumeCountdown}`
                : `Auto-resuming in ${autoResumeCountdown}`}
        </span>
        {autoResume.entry.capped && isAutoResumePending(autoResume.entry) && (
          <span className="text-2xs text-muted-foreground">(capped at 24h)</span>
        )}
        {isAutoResumePending(autoResume.entry) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {autoResume.onSnooze && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy || autoResume.busy}
                data-testid="auto-resume-snooze"
                onClick={pressed(() => void autoResume.onSnooze?.())}
              >
                Snooze 15m
              </Button>
            )}
            {autoResume.onCancel && (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={busy || autoResume.busy}
                data-testid="auto-resume-cancel"
                onClick={pressed(() => void autoResume.onCancel?.())}
              >
                Cancel
              </Button>
            )}
            {autoResume.onSwitchAccount && (
              <Button
                type="button"
                size="xs"
                variant="secondary"
                disabled={busy || autoResume.busy}
                data-testid="auto-resume-switch-account"
                onClick={pressed(() => autoResume.onSwitchAccount?.())}
              >
                {autoResume.switchAccountLabel ?? "Switch account"}
              </Button>
            )}
          </div>
        )}
      </div>
    )}
    {kind === "signed_out" && inlineSignIn && <InlineSignInAction state={inlineSignIn} />}
    {accounts?.error && (kind === "usage_limit" || kind === "signed_out") && <p role="alert" className="mt-1.5 text-warning" data-testid="account-switch-error">{accounts.error}</p>}
    {asks.map(ask => <div key={ask.requestId} className="mt-2.5">{ask.kind === "permission" && ask.toolName === "ExitPlanMode"
      ? <PlanCard ask={ask} busy={busy || answering} blockedReason={answerBlockedReason} onAnswer={(option, msg) => onPermission(ask.requestId, option, msg)} />
      : isSecretRequestAsk(ask)
      ? <SecretRequestApproval ask={ask} busy={busy || answering} blockedReason={answerBlockedReason} onAnswer={(option, secretHandleId) => (secretHandleId !== undefined ? onPermission(ask.requestId, option, undefined, secretHandleId) : onPermission(ask.requestId, option))} />
      : ask.kind === "permission"
      ? <PermissionCard ask={ask} busy={busy || answering} blockedReason={answerBlockedReason} showDetail={askDetail} onAnswer={option => void onPermission(ask.requestId, option)} />
      : <QuestionCard ask={ask} busy={busy || answering} blockedReason={answerBlockedReason} onAnswer={answers => onQuestions(ask.requestId, answers)} />}</div>)}
    <div className="mt-2.5 flex flex-wrap gap-2">
      {org && orgText && <OrgLimitActions limit={org} request={orgText.request} busy={busy} />}
      {(kind === "usage_limit" || kind === "signed_out") && accounts?.choices.map(account => (
        <Button key={account.id} size="sm" disabled={busy || !!accounts.switching} data-testid="continue-with-account"
          title={`Restart the agent on ${account.label} and resume this conversation`} onClick={pressed(() => accounts.onSwitch(account))}>
          {accounts.switching === account.id ? `Switching to ${account.label}…` : `Continue with ${account.label}`}
        </Button>
      ))}
      {offer.signIn && onSignIn && (signInDisabledReason ? (
        <span title={signInDisabledReason} data-testid="recovery-sign-in-unavailable">
          <Button size="sm" disabled aria-label={`Sign in: ${signInDisabledReason}`}>Sign in</Button>
        </span>
      ) : (
        <Button size="sm" disabled={busy || signInPending} onClick={pressed(onSignIn)}>Sign in</Button>
      ))}
      {offer.resend && onResend && <Button size="sm" disabled={busy} onClick={pressed(onResend)}>Resend last prompt</Button>}
      {offer.compact && onCompact && (
        <Button size="sm" disabled={busy} onClick={pressed(onCompact)}>
          <Shrink /> Compact now
        </Button>
      )}
      {kind === "invalid_request" && offer.continueInNewSession && onContinue && (
        <Button size="sm" variant={onCompact ? "secondary" : undefined} disabled={busy} onClick={pressed(onContinue)}>
          Continue in new session
        </Button>
      )}
      {onOpenTerminal && !native && (kind === "delivery_unconfirmed" || kind === "permission_expired") && (
        <Button size="sm" variant="outline" disabled={busy} onClick={pressed(onOpenTerminal)}>Open terminal</Button>
      )}
      {offer.retry && <Button size="sm" variant={kind === "signed_out" || kind === "invalid_request" ? "outline" : undefined} disabled={busy} onClick={pressed(() => onRetry())}>{offer.retry}</Button>}
      {offer.sendContinue && onSendContinue && <Button size="sm" variant="outline" disabled={busy} title={'Send "continue" to the agent in this conversation'} onClick={pressed(onSendContinue)}>Continue here</Button>}
      {offer.chooseModel && (
        <div
          className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5"
          onFocusCapture={onOpenModels}
          onPointerDownCapture={onOpenModels}
        >
          <OnyxSelect
            variant="compact"
            aria-label="Choose another model"
            placeholder="Choose another model"
            disabled={busy}
            value={selectedModel}
            onValueChange={setSelectedModel}
            options={models.map((model) => ({ value: model.id, label: modelOptionText(model, models) }))}
            className="h-7 min-w-[11rem] max-w-full border-border-control bg-popover text-xs"
          />
          {selectedModel && (
            <Button size="sm" variant="outline" disabled={busy} onClick={pressed(() => {
              const next = selectedModel;
              setSelectedModel("");
              onRetry(next);
            })}>
              Switch &amp; retry
            </Button>
          )}
        </div>
      )}
      <Button size="sm" variant="outline" disabled={busy} onClick={pressed(onStop)}>Stop session</Button>
      {kind !== "invalid_request" && offer.continueInNewSession && onContinue && <Button size="sm" variant="ghost" disabled={busy} onClick={pressed(onContinue)}>Continue in new session</Button>}
    </div>
    {offer.signIn && onSignIn && signInDisabledReason && <p className="mt-1.5 text-xs text-muted-foreground" data-testid="recovery-sign-in-note">{signInDisabledReason}</p>}
    {orgHint && <p className="mt-1.5 text-muted-foreground">{orgHint}</p>}
  </section>
  );
  // The space under it is the wrapper's, on the chat's colour: a margin there was a gap the transcript showed through.
  return placement === "composer" ? <div className="@container relative z-10 mx-auto w-full max-w-[var(--conversation-max-width,780px)] shrink-0 bg-chat px-6 pb-2 @max-[520px]:px-3.5">{card}</div> : card;
}
