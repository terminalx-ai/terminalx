import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { useSettingsLeaveGuard } from "./settingsLeaveGuard";
import {
  IDLE_CAP_OPTIONS,
  alertMessage,
  checkLimits,
  computeErrorMessage,
  createBudgetSentence,
  effectiveRunningLimit,
  effectiveWorkspaceLimit,
  formatHours,
  formatMicros,
  organizationCompute,
  parseAllowList,
  usageText,
  type ComputePolicy,
  type ComputePolicyView,
  type ComputeProviderUsage,
  type ComputeUsageReport,
  type LimitField,
  type LimitsText,
} from "@/lib/organizationCompute";
import { api, type ManagedComputeUsageSummary } from "@/lib/api";
import { ComputeQuotaBanner } from "@/components/cloud/ComputeQuotaBanner";
import { CAP_PROBLEM, capMicros, capText } from "@/lib/cloudTicketRuns";
import { COMPUTE_ONLY, MIXED_CURRENCY, spendMoney } from "@terminalx/portable/ticketRuns";
import { cloudProviderDescriptor, cloudProviderIsPlatform, cloudProviderLabel as providerLabel, useCloudProviderDescriptors } from "@/lib/cloudProviders";

const inputClass = "h-7 rounded-md border border-hairline bg-background px-2 text-xs disabled:opacity-60";

interface LimitsDraft extends LimitsText {
  maxIdleSuspendMinutes: string;
  /** The caps on what ticket automations spend, as typed. */
  dailySpend: string;
  monthlySpend: string;
  machineClasses: Record<string, string>;
  locations: Record<string, string>;
}

// A limit that is not set is an empty field, which says "No limit" (PRO-371).
const limitText = (limit: number | null | undefined) => (limit == null ? "" : String(limit));

const draftFrom = (policy: ComputePolicy): LimitsDraft => ({
  maxWorkspaces: limitText(policy.maxWorkspaces),
  maxRunningWorkspaces: limitText(policy.maxRunningWorkspaces),
  perMember: limitText(policy.maxRunningWorkspacesPerMember),
  createsPerHour: limitText(policy.maxCreatesPerMemberPerHour),
  createsPerDay: limitText(policy.maxCreatesPerMemberPerDay),
  maxIdleSuspendMinutes: policy.maxIdleSuspendMinutes === null ? "" : String(policy.maxIdleSuspendMinutes),
  dailySpend: capText(policy.maxDailyAutomationSpendMicros),
  monthlySpend: capText(policy.maxMonthlyAutomationSpendMicros),
  machineClasses: Object.fromEntries(Object.entries(policy.allowedMachineClasses).map(([provider, ids]) => [provider, ids.join(", ")])),
  locations: Object.fromEntries(Object.entries(policy.allowedLocations).map(([provider, ids]) => [provider, ids.join(", ")])),
});

const NO_LIMIT = "No limit";

/** What an empty field means, for its placeholder: the limit that applies anyway, or none. */
const blankMeans = (limit: number | null) => (limit === null ? NO_LIMIT : `${limit} (default)`);

// Providers the form did not edit keep whatever the server holds for them.
const allowLists = (texts: Record<string, string>, stored: Record<string, string[]>): Record<string, string[]> => ({
  ...Object.fromEntries(Object.entries(stored).filter(([provider]) => !(provider in texts))),
  ...Object.fromEntries(
    Object.entries(texts).flatMap(([provider, text]) => {
      const ids = parseAllowList(text);
      return ids ? [[provider, ids]] : [];
    }),
  ),
});

// Every provider the server describes, in its descriptors' order (PRO-415),
// and any the policy already limits. A hidden provider (see hiddenProviders)
// gets no row unless the policy already limits it, so an admin can still see
// and clear those limits.
const shownProviders = (policy: ComputePolicy, described: ReturnType<typeof useCloudProviderDescriptors>): string[] => {
  const limited = (provider: string) => Boolean(policy.allowedMachineClasses[provider]?.length || policy.allowedLocations[provider]?.length);
  const ordered = [...described.values()].sort((left, right) => left.order - right.order).filter((item) => item.listed || limited(item.id)).map((item) => item.id);
  const others = [...new Set([...Object.keys(policy.allowedMachineClasses), ...Object.keys(policy.allowedLocations)])].filter((provider) => limited(provider) && !ordered.includes(provider));
  return [...ordered, ...others];
};

const formatTime = (timestamp: number | null | undefined) => (timestamp ? new Date(timestamp).toLocaleString() : "never");

export function OrganizationCompute({ contextRevision, organizationId = null }: { contextRevision: string; organizationId?: string | null }) {
  const [view, setView] = useState<ComputePolicyView | null>(null);
  const [usage, setUsage] = useState<ComputeUsageReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [draft, setDraft] = useState<LimitsDraft | null>(null);
  // Unsaved limit edits survive refreshes and pause toggles.
  const [dirty, setDirty] = useState(false);
  useSettingsLeaveGuard(dirty);
  const [reason, setReason] = useState("");
  const contextEpoch = useRef(0);
  const loadSeq = useRef(0);

  const dirtyRef = useRef(false);
  dirtyRef.current = dirty;
  const described = useCloudProviderDescriptors();

  const loadUsage = useCallback(async (fresh: () => boolean) => {
    try {
      const report = await organizationCompute.usage();
      if (fresh()) {
        setUsage(report);
        setUsageError(null);
      }
    } catch (failure) {
      if (fresh()) setUsageError(computeErrorMessage(failure));
    }
  }, []);

  const load = useCallback(async (keepError = false) => {
    const current = ++loadSeq.current;
    const context = contextEpoch.current;
    const fresh = () => current === loadSeq.current && context === contextEpoch.current;
    setLoading(true);
    try {
      const next = await organizationCompute.policy();
      if (!fresh()) return;
      setView(next);
      setDraft((current) => (current && dirtyRef.current ? current : draftFrom(next.policy)));
      if (!keepError) setError(null);
      if (next.canEdit) await loadUsage(fresh);
      else setUsage(null);
    } catch (failure) {
      if (fresh()) setError(computeErrorMessage(failure));
    } finally {
      if (fresh()) setLoading(false);
    }
  }, [loadUsage]);

  useEffect(() => {
    setView(null);
    setUsage(null);
    setUsageError(null);
    setDraft(null);
    setDirty(false);
    setBusy(null);
    setError(null);
    void load();
    // The provider rows come from the server's descriptors: read them, so a
    // provider the server gained has its row. A failure keeps the ones the
    // app already knows.
    api.cloudProviders().catch(() => undefined);
    return () => {
      contextEpoch.current += 1;
    };
  }, [contextRevision, load]);

  const mutate = async (key: string, run: (current: ComputePolicyView) => Promise<ComputePolicyView>): Promise<boolean> => {
    if (!view || busy) return false;
    const context = contextEpoch.current;
    setBusy(key);
    setError(null);
    try {
      const next = await run(view);
      if (context !== contextEpoch.current) return false;
      // Newer than any policy read still in flight; retire those reads.
      const current = ++loadSeq.current;
      setLoading(false);
      setView(next);
      if (key === "limits" || !dirtyRef.current) {
        setDraft(draftFrom(next.policy));
        setDirty(false);
      }
      // Alerts depend on the new policy; only the usage report needs a re-read.
      if (next.canEdit) void loadUsage(() => current === loadSeq.current && context === contextEpoch.current);
      return true;
    } catch (failure) {
      if (context !== contextEpoch.current) return false;
      setError(computeErrorMessage(failure));
      void load(true);
      return false;
    } finally {
      if (context === contextEpoch.current) setBusy(null);
    }
  };

  if (!view || !draft) {
    return (
      <div className="rounded-lg border border-hairline p-3">
        <div className="text-sm font-medium">Cloud compute</div>
        {loading ? (
          <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
            <ProcessingMark tone="current" decorative className="size-3.5" /> Loading compute limits…
          </div>
        ) : (
          <div className="mt-2 flex items-center gap-2">
            <p className="text-xs text-destructive">{error}</p>
            <Button variant="ghost" size="xs" onClick={() => void load()}>
              Retry
            </Button>
          </div>
        )}
      </div>
    );
  }

  const { policy, counts, canEdit } = view;
  const check = checkLimits(draft, view);
  const limits = check.values;
  const invalid = new Set<LimitField>(check.problems.flatMap((problem) => problem.fields));
  // The spending caps, where the server has them and says in which currency.
  const spend = policy.maxDailyAutomationSpendMicros !== undefined && policy.maxMonthlyAutomationSpendMicros !== undefined ? view.automationSpend ?? null : null;
  const dailyCap = capMicros(draft.dailySpend);
  const monthlyCap = capMicros(draft.monthlySpend);
  const capsInvalid = spend !== null && (dailyCap === undefined || monthlyCap === undefined);
  const limitsInvalid = check.problems.length > 0 || capsInvalid;
  // What an empty "Running at once" would mean under the workspace limit as
  // typed: the operator's cap where there is one, else no limit (PRO-371).
  const blankRunningLimit = effectiveRunningLimit({
    ...view,
    policy: { ...policy, maxWorkspaces: invalid.has("maxWorkspaces") ? policy.maxWorkspaces : limits.maxWorkspaces, maxRunningWorkspaces: null },
  });
  // The cap per person (PRO-73) and the create budgets, where the server has them.
  const hasPerMember = policy.maxRunningWorkspacesPerMember !== undefined;
  const hasCreateBudget = policy.maxCreatesPerMemberPerHour !== undefined && policy.maxCreatesPerMemberPerDay !== undefined;
  // An empty create budget is the operator's default; "No limit" where the operator set none.
  const budgetDefaults = view.createBudgetDefaults;
  const blankBudget = (budget: number | null | undefined) => (budgetDefaults ? blankMeans(budget ?? null) : "Default");
  const budgetSentence = createBudgetSentence(
    policy.maxCreatesPerMemberPerHour ?? budgetDefaults?.perHour ?? null,
    policy.maxCreatesPerMemberPerDay ?? budgetDefaults?.perDay ?? null,
  );
  // The paused banner already says this.
  const alerts = (usage?.alerts ?? []).filter((alert) => alert.code !== "provisioning-paused");
  const idleOptions = [...new Set([...IDLE_CAP_OPTIONS, ...(policy.maxIdleSuspendMinutes === null ? [] : [policy.maxIdleSuspendMinutes])])].sort((a, b) => a - b);
  const change = (next: LimitsDraft) => {
    setDraft(next);
    setDirty(true);
  };
  // The providers TerminalX itself provides (PRO-452): no account of the organization's, so the billing note says so.
  const platformProviders = [...described.values()].filter((item) => item.listed && cloudProviderIsPlatform(item)).sort((left, right) => left.order - right.order);

  const saveLimits = () =>
    void mutate("limits", (current) =>
      organizationCompute.updatePolicy(
        {
          expectedVersion: current.policy.version,
          // An empty limit is sent as null: no limit (PRO-371).
          maxWorkspaces: limits.maxWorkspaces,
          maxRunningWorkspaces: limits.maxRunningWorkspaces,
          // Sent only to a server that reported it: an older one refuses a key it does not know.
          ...(current.policy.maxRunningWorkspacesPerMember !== undefined ? { maxRunningWorkspacesPerMember: limits.perMember } : {}),
          ...(current.policy.maxCreatesPerMemberPerHour !== undefined && current.policy.maxCreatesPerMemberPerDay !== undefined
            ? { maxCreatesPerMemberPerHour: limits.createsPerHour, maxCreatesPerMemberPerDay: limits.createsPerDay }
            : {}),
          // Left out for a server that did not report them, and where they could not be shown: left out, a cap stays as it is.
          ...(spend && dailyCap !== undefined && monthlyCap !== undefined ? { maxDailyAutomationSpendMicros: dailyCap, maxMonthlyAutomationSpendMicros: monthlyCap } : {}),
          maxIdleSuspendMinutes: draft.maxIdleSuspendMinutes ? Number(draft.maxIdleSuspendMinutes) : null,
          allowedMachineClasses: allowLists(draft.machineClasses, current.policy.allowedMachineClasses),
          allowedLocations: allowLists(draft.locations, current.policy.allowedLocations),
          // Tells a server since PRO-371 that a workspace limit of 1 here was typed, not an older desktop's stand-in for no limit.
          ...(current.noLimitAware ? { noLimitAware: true as const } : {}),
        },
        current.contextRevision,
      ),
    );

  const togglePause = () =>
    void mutate("pause", (current) =>
      organizationCompute.setProvisioningPaused(
        current.policy.version,
        !current.policy.provisioningPaused,
        current.policy.provisioningPaused ? null : reason.trim() || null,
        current.contextRevision,
      ),
    ).then((saved) => {
      if (saved) setReason("");
    });

  return (
    <div className="rounded-lg border border-hairline p-3">
      <div className="flex items-center justify-between">
        <div className="text-sm font-medium">Cloud compute</div>
        <Button variant="ghost" size="icon-xs" aria-label="Refresh cloud compute" disabled={loading} onClick={() => void load()}>
          {loading ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />}
        </Button>
      </div>
      <p className="mt-1 text-2xs leading-relaxed text-muted-foreground" aria-label="Billing responsibility">
        Cloud workspaces run on the provider account this organization connected. That provider bills the account directly for compute and storage,
        separately from agent usage and from any TerminalX plan. {spend
          ? "These limits stop new workspaces from starting. Only the caps for ticket automations are about money."
          : "These limits stop new workspaces from starting; they are not a spending cap."}{" "}
        Provider
        billing can arrive late, and stopped disks, archives and snapshots keep charging until they are deleted.
        {platformProviders.map((item) => (
          <span key={item.id} data-testid="compute-platform-billing">
            {" "}
            {item.label} is provided by TerminalX, with no provider account to connect{item.billing ? `: ${item.billing}` : ""}.
          </span>
        ))}
      </p>

      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs" aria-label="Compute status">
        <span>Workspaces {usageText(counts.workspaces, effectiveWorkspaceLimit(view))}</span>
        <span>Running {usageText(counts.running, effectiveRunningLimit(view))}</span>
      </div>
      {policy.provisioningPaused && (
        <p className="mt-2 rounded-md border border-warning/30 bg-warning/5 p-2 text-2xs" role="status">
          New workspaces are paused{policy.pausedReason ? `: ${policy.pausedReason}` : ""}. Existing workspaces keep running and billing.
        </p>
      )}
      {(policy.computeSuspendedReason || usage?.managedCompute?.computeSuspendedReason) && (
        <p className="mt-2 rounded-md border border-destructive/40 bg-destructive/10 p-2 text-2xs text-destructive" role="alert" data-testid="compute-suspended-banner">
          TerminalX compute is suspended for this organization: {policy.computeSuspendedReason || usage?.managedCompute?.computeSuspendedReason}
        </p>
      )}

      {alerts.length > 0 && (
        <ul aria-label="Compute alerts" className="mt-2 flex flex-col gap-1">
          {alerts.map((alert, index) => (
            <li
              key={`${alert.code}:${alert.provider ?? ""}:${alert.workspaceId ?? ""}:${index}`}
              className={`text-2xs ${alert.severity === "info" ? "text-muted-foreground" : "text-warning"}`}
            >
              {alertMessage(alert)}
            </li>
          ))}
        </ul>
      )}

      {canEdit ? (
        <>
          <div className="mt-3 flex flex-col gap-1.5">
            <div className="text-xs font-medium text-muted-foreground">New workspaces</div>
            <div className="flex gap-2">
              {!policy.provisioningPaused && (
                <input
                  aria-label="Pause reason"
                  placeholder="Reason (optional)"
                  className={`${inputClass} min-w-0 flex-1`}
                  value={reason}
                  maxLength={200}
                  disabled={Boolean(busy)}
                  onChange={(event) => setReason(event.target.value)}
                />
              )}
              <Button size="sm" className="h-7" variant={policy.provisioningPaused ? "default" : "outline"} disabled={Boolean(busy)} onClick={togglePause}>
                {busy === "pause" ? <ProcessingMark size="icon" tone="current" decorative /> : policy.provisioningPaused ? "Allow new workspaces" : "Pause new workspaces"}
              </Button>
            </div>
          </div>

          <form
            className="mt-3 flex flex-col gap-2"
            aria-label="Compute limits"
            onSubmit={(event) => {
              event.preventDefault();
              if (!limitsInvalid) saveLimits();
            }}
          >
            <div className="text-xs font-medium text-muted-foreground">Limits</div>
            <div className="grid grid-cols-3 gap-2">
              <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
                Workspaces
                <input
                  aria-label="Maximum workspaces"
                  inputMode="numeric"
                  // A server before PRO-371 needs a number here, so nothing is promised for an empty field.
                  placeholder={view.workspaceCeiling === null ? NO_LIMIT : undefined}
                  className={inputClass}
                  value={draft.maxWorkspaces}
                  disabled={Boolean(busy)}
                  aria-invalid={invalid.has("maxWorkspaces") || undefined}
                  onChange={(event) => change({ ...draft, maxWorkspaces: event.target.value })}
                />
              </label>
              <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
                Running at once
                <input
                  aria-label="Maximum running workspaces"
                  inputMode="numeric"
                  placeholder={blankMeans(blankRunningLimit)}
                  className={inputClass}
                  value={draft.maxRunningWorkspaces}
                  disabled={Boolean(busy)}
                  aria-invalid={invalid.has("maxRunningWorkspaces") || undefined}
                  onChange={(event) => change({ ...draft, maxRunningWorkspaces: event.target.value })}
                />
              </label>
              {hasPerMember && (
                <label className="flex flex-col gap-1 text-2xs text-muted-foreground" title="How many running workspaces one person's own creations may hold. Blank: no limit per person; the organization's limit, if it has one, applies.">
                  Running per person
                  <input
                    aria-label="Maximum running workspaces per person"
                    inputMode="numeric"
                    placeholder={NO_LIMIT}
                    className={inputClass}
                    value={draft.perMember}
                    disabled={Boolean(busy)}
                    aria-invalid={invalid.has("perMember") || undefined}
                    onChange={(event) => change({ ...draft, perMember: event.target.value })}
                  />
                </label>
              )}
              {hasCreateBudget && (
                <>
                  <label className="flex flex-col gap-1 text-2xs text-muted-foreground" title="How many workspaces one person may create in an hour, whatever became of them. Blank: this TerminalX service's default, or no limit where it has none.">
                    New per person, per hour
                    <input
                      aria-label="Maximum workspaces one person may create per hour"
                      inputMode="numeric"
                      placeholder={blankBudget(budgetDefaults?.perHour)}
                      className={inputClass}
                      value={draft.createsPerHour}
                      disabled={Boolean(busy)}
                      aria-invalid={invalid.has("createsPerHour") || undefined}
                      onChange={(event) => change({ ...draft, createsPerHour: event.target.value })}
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-2xs text-muted-foreground" title="How many workspaces one person may create in a day, whatever became of them. Blank: this TerminalX service's default, or no limit where it has none.">
                    New per person, per day
                    <input
                      aria-label="Maximum workspaces one person may create per day"
                      inputMode="numeric"
                      placeholder={blankBudget(budgetDefaults?.perDay)}
                      className={inputClass}
                      value={draft.createsPerDay}
                      disabled={Boolean(busy)}
                      aria-invalid={invalid.has("createsPerDay") || undefined}
                      onChange={(event) => change({ ...draft, createsPerDay: event.target.value })}
                    />
                  </label>
                </>
              )}
              <label className="flex flex-col gap-1 text-2xs text-muted-foreground">
                Idle suspend at most
                <select
                  aria-label="Maximum idle suspend"
                  className={inputClass}
                  value={draft.maxIdleSuspendMinutes}
                  disabled={Boolean(busy)}
                  onChange={(event) => change({ ...draft, maxIdleSuspendMinutes: event.target.value })}
                >
                  <option value="">No limit</option>
                  {idleOptions.map((minutes) => (
                    <option key={minutes} value={String(minutes)}>
                      {minutes} min
                    </option>
                  ))}
                </select>
              </label>
            </div>
            {check.problems.map((problem) => (
              <p key={problem.message} role="alert" className="text-2xs text-destructive">
                {problem.message}
              </p>
            ))}
            {spend && (
              <fieldset aria-label="Spending caps of ticket automations" className="flex min-w-0 flex-col gap-1.5 rounded-md bg-well p-2.5">
                <div className="text-xs font-medium text-muted-foreground">Ticket automations</div>
                <p className="text-2xs leading-relaxed text-muted-foreground" data-testid="automation-spend">
                  {spendMoney(spend.last24hMicros, spend)} in the last 24 hours, {spendMoney(spend.monthMicros, spend)} this month, for all of them together{spend.mixed ? `, ${MIXED_CURRENCY}` : ""}. {COMPUTE_ONLY}
                </p>
                <div className="grid grid-cols-2 gap-2">
                  {([["dailySpend", "Spend per day", dailyCap], ["monthlySpend", "Spend per month", monthlyCap]] as const).map(([field, label, cap]) => (
                    <label key={field} className="flex flex-col gap-1 text-2xs text-muted-foreground">
                      {label} ({spend.mixed ? "USD and EUR" : spend.currency})
                      <input
                        aria-label={`${label} of all ticket automations`}
                        inputMode="decimal"
                        placeholder="No cap"
                        className={inputClass}
                        value={draft[field]}
                        disabled={Boolean(busy)}
                        aria-invalid={cap === undefined || undefined}
                        onChange={(event) => change({ ...draft, [field]: event.target.value })}
                      />
                    </label>
                  ))}
                </div>
                {capsInvalid && <p role="alert" className="text-2xs text-destructive">{CAP_PROBLEM}</p>}
                <p className="text-2xs leading-relaxed text-muted-foreground">
                  At a cap no new ticket starts and no sleeping VM is woken by itself. A VM at work finishes its turn, and is put to sleep at about 110% of the cap. A cap below the price of one machine hour lets nothing start.
                </p>
              </fieldset>
            )}
            <div className="text-2xs text-muted-foreground">Allowed sizes and regions (comma-separated IDs; blank allows any)</div>
            {shownProviders(view.policy, described).map((provider) => (
              <div key={provider} className="grid grid-cols-[5rem_1fr_1fr] items-center gap-2">
                <span className="text-2xs">{providerLabel(provider)}</span>
                <input
                  aria-label={`Allowed sizes for ${providerLabel(provider)}`}
                  placeholder="Any size"
                  className={inputClass}
                  value={draft.machineClasses[provider] ?? ""}
                  disabled={Boolean(busy)}
                  onChange={(event) => change({ ...draft, machineClasses: { ...draft.machineClasses, [provider]: event.target.value } })}
                />
                <input
                  aria-label={`Allowed regions for ${providerLabel(provider)}`}
                  placeholder="Any region"
                  className={inputClass}
                  value={draft.locations[provider] ?? ""}
                  disabled={Boolean(busy)}
                  onChange={(event) => change({ ...draft, locations: { ...draft.locations, [provider]: event.target.value } })}
                />
              </div>
            ))}
            <div className="flex items-center gap-2">
              <Button size="sm" className="h-7" type="submit" disabled={Boolean(busy) || limitsInvalid}>
                {busy === "limits" ? <ProcessingMark size="icon" tone="current" decorative /> : "Save limits"}
              </Button>
              <p className="text-2xs text-faint">Lowering a limit never stops running workspaces; it refuses new ones until usage drops.</p>
            </div>
          </form>
        </>
      ) : (
        <div className="mt-3 text-2xs leading-relaxed text-muted-foreground" aria-label="Compute limits">
          <p>Only owners and admins can change compute limits.</p>
          {policy.maxRunningWorkspacesPerMember != null && (
            <p>
              Each person can have {policy.maxRunningWorkspacesPerMember} of their own workspace{policy.maxRunningWorkspacesPerMember === 1 ? "" : "s"} running at once.
            </p>
          )}
          {budgetSentence && <p>{budgetSentence}</p>}
          {spend && (policy.maxDailyAutomationSpendMicros != null || policy.maxMonthlyAutomationSpendMicros != null) && (
            <p>
              Ticket automations together may spend at most{" "}
              {[
                policy.maxDailyAutomationSpendMicros != null ? `${spendMoney(policy.maxDailyAutomationSpendMicros, spend)} in 24 hours` : null,
                policy.maxMonthlyAutomationSpendMicros != null ? `${spendMoney(policy.maxMonthlyAutomationSpendMicros, spend)} a month` : null,
              ].filter(Boolean).join(" and ")}
              . {COMPUTE_ONLY}
            </p>
          )}
          {policy.maxIdleSuspendMinutes !== null && <p>Workspaces must suspend after at most {policy.maxIdleSuspendMinutes} idle minutes.</p>}
          {[...new Set([...Object.keys(policy.allowedMachineClasses), ...Object.keys(policy.allowedLocations)])].sort().map((provider) => (
            <p key={provider}>
              {providerLabel(provider)}: sizes {policy.allowedMachineClasses[provider]?.join(", ") ?? "any"}; regions{" "}
              {policy.allowedLocations[provider]?.join(", ") ?? "any"}
            </p>
          ))}
        </div>
      )}

      {canEdit && usageError && <p className="mt-2 text-xs text-destructive">{usageError}</p>}
      {usage && <UsageReport usage={usage} organizationId={organizationId} />}
      {error && <p className="mt-2 text-xs text-destructive">{error}</p>}
    </div>
  );
}

function ManagedComputePanel({ summary, organizationId }: { summary: ManagedComputeUsageSummary; organizationId: string | null }) {
  const runningShare = summary.runningHoursIncluded > 0 ? Math.min(100, Math.round((summary.runningHoursUsed / summary.runningHoursIncluded) * 100)) : 100;
  return (
    <div className="rounded-md border border-hairline bg-well p-2.5 text-2xs" aria-label="TerminalX compute Hour Pool" data-testid="managed-compute-usage">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium text-foreground">TerminalX compute</span>
        <span className="rounded bg-add/15 px-1.5 py-0.5 text-2xs text-add">Managed · No cloud account needed</span>
      </div>
      <dl className="mt-1.5 grid grid-cols-[8.5rem_1fr] gap-x-2 gap-y-1">
        <dt className="text-muted-foreground">Running hours</dt>
        <dd className="tabular-nums">
          {summary.runningHoursUsed} / {summary.runningHoursIncluded} h{" "}
          <span className="text-faint">({summary.runningHoursRemaining} h remaining)</span>
        </dd>
        <dt className="text-muted-foreground">Stopped-disk storage</dt>
        <dd className="tabular-nums">
          {summary.stoppedDiskGiBHoursUsed} / {summary.stoppedDiskGiBHoursIncluded} GB-h{" "}
          <span className="text-faint">({summary.stoppedDiskGiBHoursRemaining} GB-h remaining)</span>
        </dd>
        <dt className="text-muted-foreground">Concurrent workspaces</dt>
        <dd className="tabular-nums">
          {summary.activeWorkspaces} / {summary.concurrentLimit}
        </dd>
      </dl>
      <div className="mt-2 h-1 overflow-hidden rounded-full bg-veil-strong" aria-hidden>
        <div className={summary.quotaExceeded ? "h-full rounded-full bg-warning" : "h-full rounded-full bg-accent"} style={{ width: `${runningShare}%` }} />
      </div>
      {summary.quotaExceeded && (
        <div className="mt-2">
          <ComputeQuotaBanner organizationId={organizationId} />
        </div>
      )}
    </div>
  );
}

function UsageReport({ usage, organizationId }: { usage: ComputeUsageReport; organizationId: string | null }) {
  return (
    <div className="mt-3 flex flex-col gap-2" aria-label="Provider usage">
      <div className="text-xs font-medium text-muted-foreground">Usage since {new Date(usage.period.start).toLocaleDateString()}</div>
      {usage.managedCompute && <ManagedComputePanel summary={usage.managedCompute} organizationId={organizationId} />}
      {usage.providers.length === 0 && !usage.managedCompute && <p className="text-2xs text-muted-foreground">No cloud workspaces yet.</p>}
      {usage.providers.map((provider) => (
        <ProviderUsage key={provider.provider} usage={provider} />
      ))}
      {usage.retained.length > 0 && (
        <>
          <div className="text-2xs font-medium text-muted-foreground">Storage that may keep charging</div>
          <ul aria-label="Retained storage" className="flex flex-col divide-y divide-hairline">
            {usage.retained.map((item) => (
              <li key={item.workspaceId} className="flex items-center gap-2 py-1.5 text-2xs" aria-label={item.name}>
                <span className="min-w-0 flex-1 truncate">
                  {item.name} · {providerLabel(item.provider)}
                </span>
                <span className="text-muted-foreground">
                  {item.kind === "stopped-disk" ? "Stopped disk" : item.kind === "archived-disk" ? "Archived" : "Deletion pending"}
                  {item.diskGiB ? ` · ${item.diskGiB} GiB` : ""}
                  {item.estimatedMonthlyMicros !== null ? ` · ~${formatMicros(item.estimatedMonthlyMicros, item.currency)}/mo` : " · price unknown"}
                  {item.deleteAfter ? ` · deleted after ${new Date(item.deleteAfter).toLocaleDateString()}` : ""}
                </span>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

function ProviderUsage({ usage }: { usage: ComputeProviderUsage }) {
  const reported = usage.providerReported;
  return (
    <div className="rounded-md bg-well p-2 text-2xs" aria-label={`${providerLabel(usage.provider)} usage`}>
      <div className="font-medium">{providerLabel(usage.provider)}</div>
      <dl className="mt-1 grid grid-cols-[7.5rem_1fr] gap-x-2 gap-y-0.5">
        <dt className="text-muted-foreground">Measured runtime</dt>
        <dd>
          {formatHours(usage.measured.runtimeSeconds)} <span className="text-faint">from TerminalX records, as of {formatTime(usage.measured.observedAt)}</span>
        </dd>
        <dt className="text-muted-foreground">Estimate</dt>
        <dd>
          {formatMicros(usage.estimate.computeMicros, usage.currency)} compute
          {usage.estimate.retainedStorageMonthlyMicros > 0 &&
            ` + ${formatMicros(usage.estimate.retainedStorageMonthlyMicros, usage.currency)}/mo retained storage`}
          {usage.estimate.retainedStorageUnpricedCount > 0 && ` (${usage.estimate.retainedStorageUnpricedCount} unpriced)`}{" "}
          <span className="text-faint">at quoted rates from {formatTime(usage.estimate.pricingObservedAt)}</span>
        </dd>
        <dt className="text-muted-foreground">Provider billing</dt>
        <dd>
          {reported.status === "unavailable" || reported.totalMicros === undefined ? (
            cloudProviderIsPlatform(usage.provider) ? (
              // TerminalX provides it (PRO-452): there is no provider console or invoice of the organization's own.
              <span className="text-faint">{cloudProviderDescriptor(usage.provider)?.billing || "Provided by TerminalX"}. There is no provider invoice for it.</span>
            ) : (
              <span className="text-faint">Not reported to TerminalX. Check the provider's console for the invoice.</span>
            )
          ) : (
            <>
              {formatMicros(reported.totalMicros, reported.currency ?? usage.currency)}{" "}
              <span className={reported.status === "delayed" ? "text-warning" : "text-faint"}>
                reported {formatTime(reported.providerReportedAt)}
                {reported.status === "delayed" ? " (delayed)" : ""}
              </span>
            </>
          )}
        </dd>
      </dl>
    </div>
  );
}
