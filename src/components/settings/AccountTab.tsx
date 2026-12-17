import { useDataPrivacy } from "@/lib/dataPrivacy";
import { ThisComputer, profile, thisComputer } from "@/lib/platform";
import { DataPrivacySettings } from "./DataPrivacySettings";
import { RegisteredSetting } from "./settingsRegistry";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { AlertTriangle, Check, LogOut, RefreshCw } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { MachineNameSettings } from "./MachineNameSettings";
import { WorkStatusSettings } from "./WorkStatusSettings";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import * as accountStore from "@/lib/account";
import { PasteSignInLink } from "@/components/account/PasteSignInLink";
import { usePairing } from "@/lib/pairing";
import { openOrganizationSettings } from "@/lib/settingsLinks";
import { api, gh, type AccountGithubIdentity, type AccountIdentity } from "@/lib/api";
import { cn } from "@/lib/cn";
import type { AccountListing } from "@/types/pairing";
import { AccountDisplayName } from "./AccountDisplayName";
import { GitHubSignInSheet } from "./GitHubSignInSheet";
import { LinearAccountRow } from "./LinearManageDialog";

/** Up to two initials from the person's name, else the first letter of their email. */
export function accountInitials(identity: AccountIdentity): string {
  const words = (identity.name ?? "").trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? [words[0], words[words.length - 1]] : words.length ? [words[0]] : [identity.email.trim()];
  return letters.map((word) => Array.from(word)[0] ?? "").join("").toLocaleUpperCase();
}

/** Who is signed in (design 09.06): initials, name with the active organization, email, GitHub username. */
function IdentityHeader({
  identity,
  githubLogin,
  action,
  saved,
}: {
  identity: AccountIdentity;
  githubLogin?: string | null;
  action?: ReactNode;
  saved?: boolean;
}) {
  return (
    <div className="flex items-center gap-3 pb-4" data-testid="account-identity">
      <span aria-hidden className="flex size-12 shrink-0 items-center justify-center rounded-full bg-accent/15 text-base font-semibold text-accent">
        {accountInitials(identity)}
      </span>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <span className={cn("truncate text-sm font-medium", saved && "rounded bg-add/10 px-1 ring-1 ring-inset ring-add/30")}>{identity.name ?? identity.email}</span>
          {identity.organization && (
            <span className="max-w-48 shrink-0 truncate rounded-md bg-accent/15 px-1.5 py-0.5 text-2xs font-medium text-accent" title="Active organization">{identity.organization}</span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <span className="truncate">{identity.email}</span>
          {githubLogin && (
            <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground" data-testid="account-github-identity">
              <span aria-hidden className="text-faint">·</span>
              <span>GitHub</span>
              <span className="font-mono text-foreground">{githubLogin}</span>
            </span>
          )}
        </div>
      </div>
      {action && <div className="ml-auto flex shrink-0 items-center gap-1.5">{action}</div>}
    </div>
  );
}

const CARD_HEADING = "mb-2 text-xs font-medium text-foreground";
const CARD_CLASS = "divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40";

/** GitHub row on Settings › Account (09.06, 09.07, 09.41): shows active GitHub account and opens Manage sheet. */
function AccountGitHubRow({
  identity,
  activeOrganizationId,
  onIdentityChanged,
}: {
  identity: AccountGithubIdentity | null;
  activeOrganizationId?: string | null;
  onIdentityChanged: () => Promise<void>;
}) {
  const [manageOpen, setManageOpen] = useState(false);
  const connected = !!identity?.login;
  const methodLabel = identity?.source === "pat" ? "personal access token" : "GitHub CLI";
  return (
    <div className="px-4 py-3.5" data-testid="account-github-row">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2 text-sm font-medium text-foreground">
            <span>GitHub</span>
            {connected && (
              <span className="inline-flex items-center gap-1 text-2xs font-normal text-add">
                <Check className="size-3" /> {identity.login}
              </span>
            )}
          </div>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            {connected
              ? `Signed in as ${identity.login} via ${methodLabel}${identity.scopes.length ? ` · scopes ${identity.scopes.join(", ")}` : ""}.`
              : "Choose how TerminalX signs in to GitHub for pull requests, pushes and issues."}
          </p>
        </div>
        <Button size="sm" variant="outline" className="shrink-0" onClick={() => setManageOpen(true)}>
          Manage
        </Button>
      </div>
      <GitHubSignInSheet
        open={manageOpen}
        identity={identity}
        activeOrganizationId={activeOrganizationId}
        onClose={() => setManageOpen(false)}
        onIdentityChanged={onIdentityChanged}
      />
    </div>
  );
}

/**
 * Whether this computer is on the account's machine list, where the account's other computers find it in
 * Add a machine → On your account (PRO-598). When it is not, the reason, so no one has to guess.
 */
function AccountListingRow({ listing, email }: { listing: AccountListing; email: string }) {
  if (listing.state === "off") return null;
  const listed = listing.state === "listed";
  return (
    <div className="px-4 py-3.5" data-testid="account-listing" data-state={listing.state}>
      <div className="text-sm font-medium text-foreground">{listed ? "On your account’s machine list" : "Not on your account’s machine list"}</div>
      {listed ? (
        <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
          Your other computers signed in as {email} find {thisComputer} under Add a machine → On your account.
        </p>
      ) : (
        <p role="status" className={listing.state === "refused" ? "mt-0.5 text-xs leading-relaxed text-warning" : "mt-0.5 text-xs leading-relaxed text-muted-foreground"}>
          Your other computers signed in as {email} cannot find {thisComputer} yet. {listing.reason}
        </p>
      )}
    </div>
  );
}

export function AccountTab() {
  const privacy = useDataPrivacy();
  const account = accountStore.useAccount();
  const pairing = usePairing();
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const { status } = account;
  const handleRetry = useCallback(async () => {
    if (retrying) return;
    setRetrying(true);
    try {
      await accountStore.refreshAccount?.();
    } finally {
      setRetrying(false);
    }
  }, [retrying]);
  const [canEditName, setCanEditName] = useState(false);
  const [githubIdentity, setGithubIdentity] = useState<AccountGithubIdentity | null>(null);
  const loadGithubIdentity = useCallback(async (refresh = false) => {
    try {
      const next = await gh.accountIdentity(refresh);
      if (next && typeof next === "object") setGithubIdentity(next);
    } catch {
      // Ignore when offline or in minimal test harnesses.
    }
  }, []);
  useEffect(() => {
    if (privacy.enabled) return;
    void loadGithubIdentity(false);
  }, [privacy.enabled, loadGithubIdentity]);
  const revision = status.state === "signed-in" && status.context?.account ? status.context.revision : undefined;
  useEffect(() => {
    if (!revision || privacy.enabled) return;
    let current = true;
    void api.phase2DesktopContractsAvailable().then((enabled) => {
      if (current) setCanEditName(enabled === true);
    }).catch(() => {});
    return () => { current = false; };
  }, [revision, privacy.enabled]);

  // Data privacy mode turns the account's features off: who is signed in, and the card that says what is off.
  if (privacy.enabled) return (
    <div className="flex flex-col gap-6">
      {account.status.identity && <IdentityHeader identity={account.status.identity} />}
      <section aria-label="Privacy">
        <h3 className={CARD_HEADING}>Privacy</h3>
        <div className={CARD_CLASS}>
          <DataPrivacySettings inCard />
        </div>
      </section>
    </div>
  );

  if (!account.ready) {
    return (
      <div className="flex flex-col gap-6">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <ProcessingMark tone="current" decorative className="size-4" /> Loading account…
        </div>
        <section aria-label="Privacy">
          <h3 className={CARD_HEADING}>Privacy</h3>
          <div className={CARD_CLASS}>
            <DataPrivacySettings inCard />
          </div>
        </section>
      </div>
    );
  }

  if (status.state === "signed-in" && status.identity) {
    const identity = status.identity;
    // The active organization's page, by id; names are not unique, so an ambiguous match opens none.
    const named = (status.organizations ?? []).filter((organization) => organization.name === identity.organization);
    const activeId = identity.organizationId ?? (named.length === 1 ? named[0].id : null);
    return (
      <div className="flex flex-col">
        <RegisteredSetting setting="account.identity"><div>
          {canEditName && revision ? (
            <AccountDisplayName key={revision} identity={identity} revision={revision}>
              {(action, saved) => <IdentityHeader identity={identity} githubLogin={githubIdentity?.login} action={action} saved={saved} />}
            </AccountDisplayName>
          ) : <IdentityHeader identity={identity} githubLogin={githubIdentity?.login} />}
        </div></RegisteredSetting>
        {status.lastError && (
          <div
            role="alert"
            data-testid="account-session-warning"
            className="mb-4 flex items-start justify-between gap-3 rounded-lg border border-warning/40 bg-warning/10 px-3.5 py-3 text-xs"
          >
            <div className="flex min-w-0 items-start gap-2">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
              <div className="min-w-0">
                <p className="font-medium text-foreground">Session attention needed</p>
                <p className="mt-0.5 leading-relaxed text-muted-foreground">{status.lastError}</p>
              </div>
            </div>
            <Button
              size="xs"
              variant="outline"
              className="shrink-0"
              disabled={retrying || account.busy}
              onClick={() => void handleRetry()}
            >
              {retrying ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw className="size-3" />}
              {retrying ? "Retrying…" : /save/i.test(status.lastError) ? "Retry save" : "Retry"}
            </Button>
          </div>
        )}
        <div className="mt-2 flex flex-col gap-6">
          <section aria-label="Connected Accounts">
            <h3 className={CARD_HEADING}>Connected Accounts</h3>
            <div className={CARD_CLASS}>
              <RegisteredSetting setting="account.github"><div>
                <AccountGitHubRow
                  identity={githubIdentity}
                  activeOrganizationId={activeId}
                  onIdentityChanged={() => loadGithubIdentity(true)}
                />
              </div></RegisteredSetting>
              <RegisteredSetting setting="account.linear"><div>
                <LinearAccountRow variant="account" />
              </div></RegisteredSetting>
            </div>
          </section>

          <section aria-label={`${ThisComputer} and Team`}>
            <h3 className={CARD_HEADING}>{ThisComputer} &amp; Team</h3>
            <div className={CARD_CLASS}>
              <MachineNameSettings />
              <AccountListingRow listing={pairing.status.accountListing} email={identity.email} />
              <WorkStatusSettings />
              {/* An organization's own settings, agent logins among them, are on its page (PRO-107); creating one is under Organizations. */}
              {identity.organization && activeId && (
                <RegisteredSetting setting="account.organizationSettings"><div className="flex items-center justify-between gap-4 px-4 py-3.5" data-testid="account-organization-settings">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-foreground">{identity.organization} settings</div>
                    <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                      Members, compute, agent logins, GitHub and the other settings of {identity.organization} are on its own page in Settings → Organizations, with each organization you belong to.
                    </p>
                  </div>
                  <Button size="sm" variant="outline" className="shrink-0" onClick={() => openOrganizationSettings(activeId)}>
                    Open
                  </Button>
                </div></RegisteredSetting>
              )}
            </div>
          </section>

          <section aria-label="Privacy and Session">
            <h3 className={CARD_HEADING}>Privacy &amp; Session</h3>
            <div className={CARD_CLASS}>
              <DataPrivacySettings inCard />
              {pairing.status.host && (
                <RegisteredSetting setting="account.sharing"><details className="px-4 py-3.5">
                  <summary className="cursor-pointer text-sm font-medium text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/40">Advanced</summary>
                  <div className="mt-3 text-xs font-medium">What {thisComputer} shares</div>
                  <p className="mt-1 text-2xs leading-relaxed text-muted-foreground">
                    The account directory receives exactly the seven binding fields below so your signed-in phone can find {thisComputer}. Sessions, projects, worktrees, transcripts, paths, scrollback, and device credentials never leave through account binding. The work status above names, for each session linked to an issue, only the issue, the session’s title and branch, its state and when it was last active.
                  </p>
                  <dl className="mt-3 grid grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-2xs">
                    <dt className="text-faint">Host ID</dt><dd className="truncate font-mono">{pairing.status.host.hostId}</dd>
                    <dt className="text-faint">Public key</dt><dd className="truncate font-mono">{pairing.status.host.publicKey}</dd>
                    <dt className="text-faint">Generation</dt><dd>{pairing.status.host.bindingGeneration}</dd>
                    <dt className="text-faint">Display name</dt>
                    <dd className="truncate">{pairing.status.host.displayName}</dd>
                    <dt className="text-faint">Platform</dt><dd>{pairing.status.host.platform}</dd>
                    <dt className="text-faint">Environment</dt><dd>{pairing.status.host.environmentKind}</dd>
                    <dt className="text-faint">Capability</dt><dd className="truncate font-mono">{pairing.status.host.capabilities.join(", ")}</dd>
                  </dl>
                  <p className="mt-3 text-2xs leading-relaxed text-faint">
                    Relay proof also sends app version {pairing.status.host.appVersion}; the directory derives liveness from the last heartbeat{pairing.status.host.lastSeenAt ? ` at ${new Date(pairing.status.host.lastSeenAt).toLocaleString()}` : ""}.
                  </p>
                </details></RegisteredSetting>
              )}
              <RegisteredSetting setting="account.signOut"><div className="px-4 py-3.5" data-testid="account-sign-out">
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-foreground">Sign out</div>
                    <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                      Signs out of TerminalX on {thisComputer}. Local sessions keep working; cloud workspaces and pairing need an account.{profile.secretStore ? ` Your session is kept in ${profile.secretStore} until then.` : null}
                    </p>
                  </div>
                  <Button variant="outline" size="sm" className="shrink-0" disabled={account.busy} onClick={() => setConfirmingSignOut(true)}>
                    <LogOut /> Sign out
                  </Button>
                </div>
                {/* Design 17.01: what signing out does, then Cancel and a red Sign out. A failure closes it and is said in the banner above. */}
                <ConfirmDialog
                  open={confirmingSignOut}
                  title="Sign out of TerminalX?"
                  action={<>{account.busy ? <ProcessingMark size="icon" tone="current" decorative /> : null} Sign out</>}
                  destructive
                  busy={account.busy}
                  onAction={() => void accountStore.signOut().finally(() => setConfirmingSignOut(false))}
                  onCancel={() => setConfirmingSignOut(false)}
                >
                  Phones paired through your account disconnect. QR and code pairings keep working, and running agents are untouched.
                </ConfirmDialog>
              </div></RegisteredSetting>
            </div>
          </section>
        </div>
      </div>
    );
  }

  const signingIn = status.state === "signing-in";
  const sessionUnreadable = status.state === "signed-out" && status.sessionUnreadable === true;
  const revokedOrg = status.accessRevokedOrg?.trim() || null;
  const accessRevokedTitle = revokedOrg
    ? `Your access to ${revokedOrg} ended`
    : status.lastError?.startsWith("Your access to ")
      ? status.lastError.replace(/\.$/, "")
      : null;
  return (
    <RegisteredSetting setting="account.identity"><div className="flex flex-col gap-4">
      {sessionUnreadable ? (
        <>
          <div
            role="alert"
            data-testid="account-session-unreadable"
            className="rounded-lg border border-warning/40 bg-warning/10 px-3.5 py-3 text-xs"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden />
              <div className="min-w-0">
                <p className="font-medium text-foreground">
                  Saved session couldn’t be read{profile.secretStore ? ` from ${profile.secretStore}` : ""}
                </p>
                <p className="mt-1 leading-relaxed text-muted-foreground">
                  {status.lastError ?? `TerminalX couldn’t read your saved account session${profile.secretStore ? ` from ${profile.secretStore}` : ""}. Unlock your credential store or retry below.`}
                </p>
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={retrying || account.busy} onClick={() => void handleRetry()}>
              {retrying ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw className="size-3.5" />}
              {retrying ? "Retrying…" : "Retry"}
            </Button>
            <Button size="sm" variant="outline" disabled={retrying || account.busy} onClick={() => void accountStore.signIn()}>
              {account.busy ? <ProcessingMark size="icon" tone="current" decorative /> : null} Sign in again
            </Button>
          </div>
        </>
      ) : (
        <>
          {accessRevokedTitle && (
            <div
              role="alert"
              data-testid="account-access-revoked"
              className="rounded-lg border border-warning/40 bg-warning/10 px-3.5 py-3 text-xs"
            >
              <p className="font-medium text-foreground">{accessRevokedTitle}</p>
              <p className="mt-1 leading-relaxed text-muted-foreground">
                Your cloud session was signed out immediately. Local sessions on {thisComputer} are unaffected. Sign in again with another account or contact an organization administrator.
              </p>
            </div>
          )}
          <div>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              Sign in through TerminalX to find and pair your devices; every local workspace and agent continues to work without an account.
            </p>
          </div>
          {signingIn && (
            <div className="flex items-center gap-2 rounded-lg bg-well px-3 py-2.5 text-xs text-muted-foreground">
              <ProcessingMark tone="current" decorative className="size-3.5" /> Finish signing in in your browser, then return here.
            </div>
          )}
          {/* The dev app asks for the link in a dialog as sign-in starts; a built app shows the field as a fallback. */}
          {signingIn && !import.meta.env.DEV && <PasteSignInLink />}
          {status.lastError && !accessRevokedTitle && <p className="text-xs text-destructive">{status.lastError}</p>}
          <div>
            <Button size="sm" disabled={account.busy} onClick={() => void accountStore.signIn()}>
              {account.busy ? <ProcessingMark size="icon" tone="current" decorative /> : null} {signingIn ? "Open sign-in again" : "Sign in"}
            </Button>
          </div>
        </>
      )}
      {/* Design 09.41: GitHub and Linear rows stay visible and connected even while signed out of TerminalX. */}
      <div className="mt-2 flex flex-col gap-6">
        <section aria-label="Connected Accounts">
          <h3 className={CARD_HEADING}>Connected Accounts</h3>
          <div className={CARD_CLASS}>
            <RegisteredSetting setting="account.github"><div>
              <AccountGitHubRow
                identity={githubIdentity}
                activeOrganizationId={null}
                onIdentityChanged={() => loadGithubIdentity(true)}
              />
            </div></RegisteredSetting>
            <RegisteredSetting setting="account.linear"><div>
              <LinearAccountRow variant="account" />
            </div></RegisteredSetting>
          </div>
        </section>
        {/* Data privacy mode works without an account. */}
        <section aria-label="Privacy">
          <h3 className={CARD_HEADING}>Privacy</h3>
          <div className={CARD_CLASS}>
            <DataPrivacySettings inCard />
          </div>
        </section>
      </div>
    </div></RegisteredSetting>
  );
}
