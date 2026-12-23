import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { OnyxSelect } from "@/components/ui/select";
import { CloudCreateWorkspace } from "./CloudCreateWorkspace";
import { getAccount, refreshAccount, useAccount } from "@/lib/account";
import { organizationName } from "@/lib/organizationName";
import { api, errorMessage } from "@/lib/api";
import { applyCloudSnapshot, defaultOrgId, refreshCloudCatalog } from "@/lib/cloudCatalog";
import { openCloudSession, openCloudWorkspaceChat } from "@/lib/cloudDashboard";
import { openCloudSetup } from "@/lib/cloudSetupFlow";
import { isMultiOrg } from "@/lib/multiOrg";
import { cloudSessionKey, cloudWorkspaceKey } from "@/types/target";

interface DialogState {
  open: boolean;
  organizationId: string | null;
}

let dialogState: DialogState = { open: false, organizationId: null };
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
const __get_snapshot = () => dialogState;
const __server_snapshot: DialogState = { open: false, organizationId: null };
const __get_server_snapshot = () => __server_snapshot;

/**
 * Open (or close) the full new-workspace form: several repositories with
 * their base branches, the provider, and who can see it. A project's `+` is
 * the quicker way to one more session; this is the explicit, priced step.
 */
export function openNewCloudWorkspace(next = true, options?: { organizationId?: string | null }) {
  const organizationId = next ? (options?.organizationId?.trim() || null) : null;
  dialogState = { open: next, organizationId };
  for (const listener of [...listeners]) listener();
}

/** Mounted once (AppShell): the dialog for `openNewCloudWorkspace`. */
export function NewCloudWorkspaceDialogHost() {
  const { open, organizationId } = useSyncExternalStore(
    __subscribe_listeners,
    __get_snapshot,
    __get_server_snapshot,
  );
  return open ? <NewCloudWorkspaceDialog requestedOrganizationId={organizationId} /> : null;
}

function NewCloudWorkspaceDialog({ requestedOrganizationId }: { requestedOrganizationId: string | null }) {
  const { status } = useAccount();
  const signedIn = status.state === "signed-in";
  const organizations = useMemo(() => (signedIn ? (status.organizations ?? []) : []), [signedIn, status]);
  const cloudOrganizations = useMemo(() => organizations.filter((org) => org.cloud?.enabled === true), [organizations]);
  const activeOrgId = defaultOrgId(status);
  const activeOrg = useMemo(
    () => (activeOrgId ? organizations.find((org) => org.id === activeOrgId) ?? null : null),
    [activeOrgId, organizations],
  );

  const [chosenOrgId, setChosenOrgId] = useState<string | null>(null);
  const [trackingCreation, setTrackingCreation] = useState(false);
  useEffect(() => {
    setChosenOrgId(null);
    setTrackingCreation(false);
  }, [requestedOrganizationId]);

  const targetOrgId = useMemo(() => {
    if (!signedIn) return null;
    const explicit = chosenOrgId || requestedOrganizationId;
    if (explicit) {
      if (cloudOrganizations.some((org) => org.id === explicit)) return explicit;
      if (cloudOrganizations.length === 0 && organizations.some((org) => org.id === explicit)) return explicit;
    }
    if (activeOrgId && (cloudOrganizations.length === 0 || activeOrg?.cloud?.enabled === true)) return activeOrgId;
    if (cloudOrganizations[0]) return cloudOrganizations[0].id;
    if (activeOrgId) return activeOrgId;
    return organizations[0]?.id ?? null;
  }, [signedIn, chosenOrgId, requestedOrganizationId, organizations, cloudOrganizations, activeOrgId, activeOrg]);

  const targetOrg = useMemo(
    () => (targetOrgId ? organizations.find((org) => org.id === targetOrgId) ?? null : null),
    [targetOrgId, organizations],
  );

  const needsSelection = Boolean(signedIn && targetOrgId && activeOrgId !== targetOrgId);
  // Only auto-select when switching will not disrupt open cloud sessions in another active org.
  const canAutoSelect = Boolean(
    needsSelection && (!activeOrgId || isMultiOrg(status) || activeOrg?.cloud?.enabled !== true),
  );

  const [activation, setActivation] = useState<{ orgId: string; state: "pending" | "error"; error?: string } | null>(null);
  const selectFlight = useRef(false);
  const attemptedOrg = useRef<string | null>(null);
  const revision = status.context?.revision ?? "";

  useEffect(() => {
    if (!needsSelection) {
      attemptedOrg.current = null;
      setActivation(null);
    }
  }, [needsSelection]);

  const activateOrg = useCallback(
    async (orgId: string) => {
      if (selectFlight.current) return;
      selectFlight.current = true;
      attemptedOrg.current = orgId;
      setActivation({ orgId, state: "pending" });
      try {
        await api.organizationSelect(orgId, revision);
        await refreshAccount();
        // If refreshAccount coalesced onto a pre-select statusFlight, read once more so the new active org lands.
        if (defaultOrgId(getAccount().status) !== orgId) {
          await refreshAccount();
        }
        setActivation((current) => (current?.orgId === orgId ? null : current));
      } catch (failure) {
        setActivation({ orgId, state: "error", error: errorMessage(failure) });
      } finally {
        selectFlight.current = false;
      }
    },
    [revision],
  );

  const anyActivating = activation?.state === "pending";

  useEffect(() => {
    if (!needsSelection || !targetOrgId || !canAutoSelect || anyActivating) return;
    if (attemptedOrg.current === targetOrgId) return;
    void activateOrg(targetOrgId);
  }, [needsSelection, targetOrgId, canAutoSelect, anyActivating, activateOrg]);

  if (!signedIn) return null;

  const scope = status.context?.scope ?? "signed-in";
  const targetOrgName =
    targetOrg?.name
    ?? (targetOrgId && targetOrgId === activeOrgId ? status.identity?.organization : null)
    ?? status.identity?.organization
    ?? "your organization";

  const refresh = () => void refreshCloudCatalog(targetOrgId ?? null);
  const close = () => {
    openNewCloudWorkspace(false);
    refresh();
  };

  const activationError = activation?.orgId === targetOrgId && activation.state === "error" ? activation.error : null;
  const showingPending =
    anyActivating || (canAutoSelect && !activationError && attemptedOrg.current !== targetOrgId);
  const showOrgPicker = cloudOrganizations.length > 1 && targetOrgId !== null && !trackingCreation;

  return (
    <Dialog open onOpenChange={(next) => !next && close()}>
      <DialogContent
        width="max-w-[40rem]"
        layout="pinned"
        className="max-h-[min(85dvh,calc(100dvh-2rem))]"
        data-testid="cloud-new-workspace-dialog"
      >
        <DialogHeader>
          <DialogTitle className="pr-7 text-base font-semibold tracking-tight text-foreground">
            New cloud workspace
          </DialogTitle>
          <DialogDescription className="text-xs leading-relaxed text-muted-foreground">
            A new machine in {targetOrgName}, with its price shown before anything is created.
          </DialogDescription>
        </DialogHeader>

        {showOrgPicker && (
          <div className="mb-3 flex shrink-0 items-center justify-between gap-3 text-xs">
            <span className="font-medium text-foreground">Organization</span>
            <OnyxSelect
              aria-label="Organization"
              data-testid="cloud-new-workspace-org-select"
              className="h-8 w-56 rounded-md bg-transparent px-2 text-xs"
              value={targetOrgId}
              disabled={anyActivating}
              onValueChange={(next) => {
                attemptedOrg.current = null;
                setActivation(null);
                setChosenOrgId(next);
              }}
              options={cloudOrganizations.map((org) => ({ value: org.id, label: organizationName(org) }))}
            />
          </div>
        )}

        {!targetOrgId ? (
          <div
            className="flex flex-col gap-3 rounded-lg border border-hairline bg-well p-4 text-xs"
            data-testid="cloud-new-workspace-no-org"
          >
            <p className="text-muted-foreground">
              No organization is active for cloud workspaces yet. Finish setting up cloud compute for an organization to launch a Cloud VM.
            </p>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="accent"
                onClick={() => {
                  close();
                  openCloudSetup({ kind: "create" });
                }}
              >
                Set up cloud compute
              </Button>
              <Button type="button" size="sm" variant="outline" onClick={() => void refreshAccount()}>
                Refresh
              </Button>
            </div>
          </div>
        ) : needsSelection ? (
          <div
            className="flex flex-col gap-3 rounded-lg border border-hairline bg-well p-4 text-xs"
            data-testid="cloud-new-workspace-org-activation"
          >
            {showingPending ? (
              <div className="flex items-center gap-2 text-muted-foreground" role="status">
                <ProcessingMark tone="current" decorative className="size-3.5" />
                <span>Preparing {targetOrgName}…</span>
              </div>
            ) : activationError ? (
              <>
                <p className="text-destructive" role="alert">
                  Could not select {targetOrgName} ({activationError}).
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={() => void activateOrg(targetOrgId)}>
                    Try again
                  </Button>
                </div>
              </>
            ) : (
              <>
                <p className="text-muted-foreground">
                  Switch your active organization to {targetOrgName} to load its compute providers and create a workspace.
                  {!isMultiOrg(status) && activeOrg?.cloud?.enabled ? ` Cloud sessions open in ${activeOrg.name} will close.` : ""}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <Button type="button" size="sm" variant="accent" onClick={() => void activateOrg(targetOrgId)}>
                    Switch to {targetOrgName}
                  </Button>
                </div>
              </>
            )}
          </div>
        ) : (
          <CloudCreateWorkspace
            key={`${scope}:${targetOrgId}`}
            organizationId={targetOrgId}
            onChanged={refresh}
            onProgress={(snapshot) => {
              setTrackingCreation(true);
              applyCloudSnapshot(snapshot);
            }}
            onOpen={(item) => {
              close();
              if (item.workspace.launch?.sessionId) {
                openCloudSession(
                  cloudSessionKey(item.workspace.orgId, item.workspace.id, item.workspace.launch.sessionId),
                  item.workspace.launch.tabId ?? null,
                );
              } else {
                openCloudWorkspaceChat(cloudWorkspaceKey(item.workspace.orgId, item.workspace.id));
              }
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
