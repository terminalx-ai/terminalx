import { CircleAlert, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { openOrganizationBilling, openOrganizationProviders } from "@/lib/settingsLinks";

export const COMPUTE_QUOTA_EXCEEDED_CODE = "COMPUTE_QUOTA_EXCEEDED";
export const COMPUTE_QUOTA_EXCEEDED_MESSAGE =
  "Your organization has reached its included TerminalX compute quota for this billing period. Upgrade your plan or connect your own cloud provider.";

/**
 * Shown whenever TerminalX-managed compute blocks a create or start due to
 * `COMPUTE_QUOTA_EXCEEDED` (or on Organization › Cloud compute when the
 * organization's monthly Hour Pool is exhausted, PRO-146).
 */
export function ComputeQuotaBanner({
  organizationId = null,
  message = COMPUTE_QUOTA_EXCEEDED_MESSAGE,
  onViewBilling,
  onConnectProvider,
  onDismiss,
}: {
  organizationId?: string | null;
  message?: string;
  onViewBilling?: () => void;
  onConnectProvider?: () => void;
  onDismiss?: () => void;
}) {
  return (
    <div
      role="alert"
      data-testid="compute-quota-exceeded-banner"
      data-tone="attention"
      className="tx-notice flex items-start gap-3 rounded-xl px-4 py-3"
    >
      <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <p className="text-body text-foreground">{message}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="secondary" onClick={() => (onViewBilling ? onViewBilling() : openOrganizationBilling(organizationId))}>
            View billing
          </Button>
          <Button size="sm" variant="ghost" onClick={() => (onConnectProvider ? onConnectProvider() : openOrganizationProviders(organizationId))}>
            Connect your own provider
          </Button>
        </div>
      </div>
      {onDismiss && <Button variant="ghost" size="icon-xs" aria-label="Dismiss" onClick={onDismiss}><X /></Button>}
    </div>
  );
}
