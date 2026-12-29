import { useCallback, useEffect, useRef, useState } from "react";
import { PRIVACY_MESSAGE, useDataPrivacy } from "@/lib/dataPrivacy";
import { AlertTriangle, ArrowLeftRight, Check, Clipboard, ExternalLink, Gem, LogOut, Settings, UserRound, X } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/menu";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import * as accountStore from "@/lib/account";
import { organizationName, organizationSwitchTargets, switchOrganization, useOrganizationVisibility } from "@/lib/organizationVisibility";
import { useOrganizationSwitchingEnabled } from "@/lib/organizationVisibilityGate";
import { thisComputer } from "@/lib/platform";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { openPlans } from "@/lib/sessions";
import { AccountAvatar } from "./AccountAvatar";
import { RelayStatus } from "./RelayStatus";
import { usePairing } from "@/lib/pairing";
import { cn } from "@/lib/cn";
import { WithTooltip } from "@/components/ui/tooltip";

/**
 * The account in the sidebar: signed in, its picture and name opening the account menu (organization, Settings, Log out);
 * signed out, Sign in. `compact`: the quiet sidebar footer's form, the picture (or a person) alone, same menu.
 */
export function AccountSidebarEntry({ onOpenAccount, compact = false }: { onOpenAccount: () => void; compact?: boolean }) {
  const privacy = useDataPrivacy();
  const account = accountStore.useAccount();
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const handleRetry = useCallback(async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await accountStore.refreshAccount?.();
    } finally {
      setRetrying(false);
    }
  }, [retrying]);
  // Dropped, or reconnecting after a drop (a retry is counted): the moments the line has something to say.
  const { relay } = usePairing().status;
  const relayDropped = relay.phase === "offline" || (relay.phase === "connecting" && relay.attempt > 0);
  const identity = account.status.identity;
  const sessionWarning = !privacy.enabled && !!account.status.lastError;
  const plan = privacy.ready && !privacy.enabled
    ? account.status.organizations?.find((org) => org.id === identity?.organizationId)?.plan
    : undefined;
  // Which organization the sidebar shows; none is marked while it shows them all.
  const switching = useOrganizationSwitchingEnabled();
  const visibility = useOrganizationVisibility();
  const { organizationDisplay } = usePrefs();
  const organizations = switching ? organizationSwitchTargets(account.status) : [];
  const shownOrganization = organizationDisplay === "one" ? visibility.selectedOrganization : null;
  if (account.status.state === "signed-in" && identity) {
    return (
      // One line, the picture and the name, opening a menu: the email it is signed in as, Settings, and Log out. Relay's state
      // shows under it only when the relay has dropped, with its retry; connected, connecting or not configured is the
      // normal case and lives in Settings → Devices.
      <div className={cn("relative min-w-0", compact ? "shrink-0" : "w-full")}>
        <DropdownMenu>
          <WithTooltip label={compact ? [identity.email, identity.organization, sessionWarning ? account.status.lastError : null, relayDropped ? "Relay disconnected" : null].filter(Boolean).join(" · ") : undefined}>
            <DropdownMenuTrigger asChild>
              {compact ? (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Account"
                  data-testid="sidebar-account-compact"
                  className={cn("relative rounded-lg text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50", (relayDropped || sessionWarning) && "ring-1 ring-warning/60")}
                >
                  <AccountAvatar identity={identity} />
                  {sessionWarning && (
                    <span aria-hidden data-testid="sidebar-account-warning" className="absolute top-1 right-1 size-2 rounded-full bg-warning ring-1 ring-background" />
                  )}
                </Button>
              ) : (
                <Button
                  variant="ghost"
                  className={cn("w-full min-w-0 justify-start gap-2 overflow-hidden rounded-lg px-2 hover:bg-surface-hover focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50", (privacy.enabled || relayDropped) && "h-auto py-1.5")}
                  title={[identity.email, identity.organization, sessionWarning ? account.status.lastError : null].filter(Boolean).join(" · ")}
                >
                  <AccountAvatar identity={identity} />
                  <span className="min-w-0 flex-1 text-left">
                    <span className="block truncate">{identity.name ?? identity.email}</span>
                    {(privacy.enabled || relayDropped) && <span aria-hidden className="mt-0.5 block h-[15px]" />}
                  </span>
                  {sessionWarning && (
                    <AlertTriangle aria-hidden data-testid="sidebar-account-warning" className="size-3.5 shrink-0 text-warning" />
                  )}
                  {plan && <span aria-hidden className="max-w-16 shrink-0 truncate rounded border border-hairline px-1.5 py-0.5 text-xs text-muted-foreground">{plan.plan}</span>}
                </Button>
              )}
            </DropdownMenuTrigger>
          </WithTooltip>
          <DropdownMenuContent side="top" align="start" className="w-60">
            <div className="truncate px-2 py-1.5 text-xs text-muted-foreground" title={identity.email}>{identity.email}</div>
            {sessionWarning && (
              <div className="mx-1 mb-1 rounded-md border border-warning/40 px-2 py-1.5 text-xs leading-snug text-warning" role="alert">
                {account.status.lastError}
              </div>
            )}
            <DropdownMenuSeparator />
            {plan && (
              <DropdownMenuItem onSelect={openPlans}>
                <Gem className={plan.plan === "free" ? "text-warning" : undefined} />
                <span>{plan.plan === "free" ? "Upgrade to Pro" : "View plans"}</span>
              </DropdownMenuItem>
            )}
            {organizations.length > 1 && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger><ArrowLeftRight /> Switch organization</DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="w-56">
                  <DropdownMenuItem role="menuitemradio" aria-checked={shownOrganization === null} onSelect={() => { setPrefs({ organizationDisplay: "all" }); }}>
                    {shownOrganization === null ? <Check /> : <span aria-hidden className="size-4 shrink-0" />}
                    <span className="truncate">All organizations</span>
                  </DropdownMenuItem>
                  {organizations.map(({ id, org }) => (
                    <DropdownMenuItem key={id} role="menuitemradio" aria-checked={id === shownOrganization} onSelect={() => { switchOrganization(id); }}>
                      {id === shownOrganization ? <Check /> : <span aria-hidden className="size-4 shrink-0" />}
                      <span className="truncate">{org ? organizationName(org) : `Only ${thisComputer}`}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            <DropdownMenuItem onSelect={onOpenAccount}><Settings /> Settings</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => setConfirmSignOut(true)} disabled={account.busy}><LogOut /> Log out</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <ConfirmDialog
          open={confirmSignOut}
          title="Log out of TerminalX?"
          action="Log out"
          destructive
          busy={account.busy}
          onAction={() => {
            setConfirmSignOut(false);
            void accountStore.signOut();
          }}
          onCancel={() => setConfirmSignOut(false)}
        >
          You will be signed out of {identity.email}. Cloud VMs and synced settings will pause until you sign back in.
        </ConfirmDialog>
        {compact ? null : privacy.enabled ? <span className="absolute right-2 bottom-1.5 left-10 truncate text-xs text-faint">{PRIVACY_MESSAGE}</span> : relayDropped && <RelayStatus />}
      </div>
    );
  }

  const signingIn = account.status.state === "signing-in";
  if (signingIn) return <SigningInEntry compact={compact} disabled={privacy.enabled || !account.ready || account.busy} />;

  const sessionUnreadable = account.status.state === "signed-out" && account.status.sessionUnreadable === true;
  if (sessionUnreadable) {
    const unreadableTitle = privacy.enabled
      ? PRIVACY_MESSAGE
      : account.status.lastError ?? "Saved session couldn’t be read. Click to retry.";
    if (compact) {
      return (
        <WithTooltip label={unreadableTitle}>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={retrying ? "Retrying session" : "Session locked — retry"}
            data-testid="sidebar-account-compact"
            data-session-unreadable="true"
            className="shrink-0 rounded-lg text-warning ring-1 ring-warning/60 hover:bg-surface-hover focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
            disabled={privacy.enabled || !account.ready || account.busy || retrying}
            onClick={() => void handleRetry()}
          >
            {retrying ? <ProcessingMark size="icon" tone="current" decorative /> : <AlertTriangle className="size-4" />}
          </Button>
        </WithTooltip>
      );
    }
    return (
      <Button
        variant="ghost"
        data-testid="sidebar-account-unreadable"
        className="w-full min-w-0 justify-start gap-2 overflow-hidden rounded-lg px-2 text-warning hover:bg-surface-hover focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
        disabled={privacy.enabled || !account.ready || account.busy || retrying}
        onClick={() => void handleRetry()}
        title={unreadableTitle}
      >
        {retrying ? <ProcessingMark size="icon" tone="current" decorative className="shrink-0" /> : <AlertTriangle className="size-4 shrink-0" />}
        <span className="min-w-0 flex-1 truncate text-left">Session locked</span>
        <span className="shrink-0 text-xs font-medium">{retrying ? "Retrying…" : "Retry"}</span>
      </Button>
    );
  }

  const signInClick = () => void accountStore.signIn();
  if (compact) {
    const label = "Sign in";
    return (
      <WithTooltip label={privacy.enabled ? PRIVACY_MESSAGE : account.status.lastError ?? label}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          data-testid="sidebar-account-compact"
          className="shrink-0 rounded-lg text-muted-foreground hover:bg-surface-hover hover:text-foreground focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
          disabled={privacy.enabled || !account.ready || account.busy}
          onClick={signInClick}
        >
          {!account.ready ? <ProcessingMark size="icon" tone="current" decorative /> : <UserRound />}
        </Button>
      </WithTooltip>
    );
  }
  return (
    <Button
      variant="ghost"
      className="w-full min-w-0 justify-start gap-2 overflow-hidden rounded-lg px-2 hover:bg-surface-hover focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50"
      disabled={privacy.enabled || !account.ready || account.busy}
      onClick={signInClick}
      title={privacy.enabled ? PRIVACY_MESSAGE : account.status.lastError ?? undefined}
    >
      {!account.ready ? <ProcessingMark size="icon" tone="current" decorative className="shrink-0" /> : <UserRound className="shrink-0" />}
      <span className="min-w-0 truncate">Sign in</span>
    </Button>
  );
}

const WAITING_LABEL = "Waiting for sign-in in your browser";
/** How long a sign-in waits on the browser before coming back to the app offers its menu by itself. */
const STALLED_SIGN_IN_MS = 20_000;

/**
 * A sign-in under way in the browser. The entry says it is waiting, and opens a small menu: open the sign-in page
 * again, or cancel. Coming back to the app after a while with the sign-in still waiting opens that menu once, since
 * the page was most likely closed or lost. In the dev app the menu also brings back the paste-link dialog, which
 * finishes the sign-in under way without starting another.
 */
function SigningInEntry({ compact, disabled }: { compact: boolean; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const startedAt = useRef(Date.now());
  const offered = useRef(false);
  useEffect(() => {
    const onFocus = () => {
      if (offered.current || Date.now() - startedAt.current < STALLED_SIGN_IN_MS) return;
      offered.current = true;
      setOpen(true);
    };
    globalThis.addEventListener("focus", onFocus);
    return () => globalThis.removeEventListener("focus", onFocus);
  }, []);
  const ring = "focus-visible:border-transparent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50";
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <WithTooltip label={compact ? WAITING_LABEL : undefined}>
        <DropdownMenuTrigger asChild>
          {compact ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Finish signing in"
              data-testid="sidebar-account-compact"
              className={cn("shrink-0 rounded-lg text-muted-foreground hover:bg-surface-hover hover:text-foreground", ring)}
              disabled={disabled}
            >
              <ProcessingMark size="icon" tone="current" decorative />
            </Button>
          ) : (
            <Button
              variant="ghost"
              className={cn("w-full min-w-0 justify-start gap-2 overflow-hidden rounded-lg px-2 hover:bg-surface-hover", ring)}
              disabled={disabled}
              title={WAITING_LABEL}
            >
              <ProcessingMark size="icon" tone="current" decorative className="shrink-0" />
              <span className="min-w-0 truncate">Finish signing in</span>
            </Button>
          )}
        </DropdownMenuTrigger>
      </WithTooltip>
      <DropdownMenuContent side="top" align="start" className="w-60">
        <div className="px-2 py-1.5 text-xs text-muted-foreground">{WAITING_LABEL}</div>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void accountStore.signIn()}><ExternalLink /> Reopen the sign-in page</DropdownMenuItem>
        {import.meta.env.DEV && <DropdownMenuItem onSelect={accountStore.openPasteLink}><Clipboard /> Paste the sign-in link</DropdownMenuItem>}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void accountStore.cancelSignIn()}><X /> Cancel sign-in</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
