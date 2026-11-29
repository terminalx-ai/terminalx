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
}: {
  organizationId?: string | null;
  message?: string;
  onViewBilling?: () => void;
  onConnectProvider?: () => void;
}) {
  return (
    <div
      role="alert"
      data-testid="compute-quota-exceeded-banner"
      className="flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-xs"
    >
      <p className="font-medium text-foreground">{message}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => (onViewBilling ? onViewBilling() : openOrganizationBilling(organizationId))}
        >
          View billing
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          onClick={() => (onConnectProvider ? onConnectProvider() : openOrganizationProviders(organizationId))}
        >
          Connect your own provider
        </Button>
      </div>
    </div>
  );
}
