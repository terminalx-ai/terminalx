import { useState } from "react";
import { useAccount } from "@/lib/account";
import { refreshDesktopOrganizations } from "@/lib/desktopOrganizations";
import { Button } from "@/components/ui/button";

/** Membership discovery has its own state; an empty workspace catalog says nothing about membership. */
export function OrganizationsTabState({ alwaysRefresh = false }: { alwaysRefresh?: boolean }) {
  const { status, ready, busy } = useAccount();
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const error = !!status.lastError || failed;
  const loading = ready === false || status.state === "signing-in" || (status.state === "signed-in" && !status.organizations);
  const empty = status.state === "signed-in" && status.organizations?.length === 0;
  if (!alwaysRefresh && !error && !loading && !empty) return null;
  if (status.state === "signed-out" && !error && !loading) return null;
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-2 py-2 text-support text-muted-foreground">
    {error ? <p role="alert">Could not refresh your organizations. What you see may be out of date.</p>
      : loading ? <p role="status">Loading organizations…</p>
      : empty ? <p role="status">You do not belong to any organizations yet.</p> : null}
    <Button size="xs" variant="secondary" disabled={refreshing || busy} onClick={() => {
      setRefreshing(true); setFailed(false);
      void refreshDesktopOrganizations().catch(() => setFailed(true)).finally(() => setRefreshing(false));
    }}>{refreshing ? "Refreshing organizations…" : "Refresh organizations"}</Button>
  </div>;
}
