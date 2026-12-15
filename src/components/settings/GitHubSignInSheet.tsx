import { useState } from "react";
import { Check, ExternalLink, KeyRound, Trash2 } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { errorMessage, gh, type AccountGithubIdentity } from "@/lib/api";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { GH_INSTALL_URL } from "@/lib/ghInstall";
import { openOrganizationSettings } from "@/lib/settingsLinks";
import { secretStoreThe, thisComputer } from "@/lib/platform";
import { cn } from "@/lib/cn";

export const GITHUB_CREATE_PAT_URL =
  "https://github.com/settings/personal-access-tokens/new?name=TerminalX&description=TerminalX+local+Git+and+PR+access&contents=write&pull_requests=write&checks=read";

const MIN_PAT_LENGTH = 30;

/** Client-side GitHub PAT shape check before sending to native verification. */
export function validateGitHubPatFormat(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "Enter a GitHub personal access token.";
  if (/\s/.test(trimmed)) return "Tokens cannot contain spaces or line breaks.";
  if (!trimmed.startsWith("github_pat_") && !trimmed.startsWith("ghp_")) {
    return "GitHub personal access tokens start with github_pat_ or ghp_.";
  }
  if (!/^[A-Za-z0-9_]+$/.test(trimmed)) {
    return "That token contains invalid characters.";
  }
  if (trimmed.length < MIN_PAT_LENGTH) {
    return "That token looks incomplete. Paste the full token from GitHub.";
  }
  return null;
}

export function GitHubSignInSheet({
  open,
  identity,
  activeOrganizationId,
  onClose,
  onIdentityChanged,
}: {
  open: boolean;
  identity: AccountGithubIdentity | null;
  activeOrganizationId?: string | null;
  onClose: () => void;
  onIdentityChanged: () => Promise<void> | void;
}) {
  const [token, setToken] = useState("");
  const [showPatInput, setShowPatInput] = useState(false);
  const [busy, setBusy] = useState<"save" | "remove" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const patActive = identity?.patConfigured === true;
  const ghActive = !patActive && identity?.source === "gh" && !!identity.login;

  const saveToken = async () => {
    const formatError = validateGitHubPatFormat(token);
    if (formatError) {
      setError(formatError);
      return;
    }
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      const saved = await gh.patSet(token.trim());
      setToken("");
      setShowPatInput(false);
      await onIdentityChanged();
      setNotice(saved.login ? `Signed in as ${saved.login} using a personal access token.` : "Personal access token saved.");
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  const removeToken = async () => {
    setBusy("remove");
    setError(null);
    setNotice(null);
    try {
      await gh.patRemove();
      setToken("");
      setShowPatInput(false);
      await onIdentityChanged();
      setNotice("Removed personal access token. Restored GitHub CLI login.");
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  const summary = identity?.login
    ? `Signed in as ${identity.login}${
        identity.scopes.length > 0
          ? ` · scopes ${identity.scopes.join(", ")}`
          : identity.source === "pat"
            ? " · personal access token"
            : ""
      }`
    : "Not signed in to GitHub on this computer.";

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent width="max-w-lg" data-testid="github-sign-in-sheet">
        <DialogTitle className="text-base font-medium">
          Choose how TerminalX signs in to GitHub on {thisComputer}.
        </DialogTitle>
        <DialogDescription className="mt-1 text-xs text-muted-foreground" data-testid="github-sheet-summary">
          {summary}
        </DialogDescription>

        <div className="mt-4 flex flex-col gap-2.5">
          {/* Method 1: GitHub CLI · Recommended */}
          <div
            className={cn(
              "rounded-lg border p-3 text-xs",
              ghActive ? "border-accent/50 bg-selected/40" : "border-hairline bg-well/40",
            )}
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-foreground">GitHub CLI</span>
                  <span className="rounded bg-accent/15 px-1.5 py-0.5 text-2xs font-medium text-accent">Recommended</span>
                  {ghActive && (
                    <span className="inline-flex items-center gap-1 text-2xs font-medium text-add">
                      <Check className="size-3" /> Active
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  {identity?.ghInstalled
                    ? identity.ghLogin
                      ? `Uses your existing gh login (${identity.ghLogin}) for pull requests, issues and checks.`
                      : "GitHub CLI is installed. Sign in with gh auth login in a terminal to use it."
                    : "Install the GitHub CLI (gh) to share its credentials with TerminalX."}
                </p>
              </div>
              {!identity?.ghInstalled ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="shrink-0"
                  onClick={() => void openExternalWebUrl(GH_INSTALL_URL)}
                >
                  Install gh <ExternalLink className="size-3" />
                </Button>
              ) : patActive ? (
                <Button
                  size="sm"
                  variant="outline"
                  className="shrink-0"
                  disabled={busy !== null}
                  onClick={() => void removeToken()}
                >
                  Use gh login
                </Button>
              ) : null}
            </div>
          </div>

          {/* Method 2: TerminalX GitHub app · Install */}
          <div className="rounded-lg border border-hairline bg-well/40 p-3 text-xs">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="font-medium text-foreground">TerminalX GitHub app</div>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  Connect repositories for your cloud organization without storing personal credentials on cloud machines.
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                className="shrink-0"
                onClick={() => {
                  onClose();
                  openOrganizationSettings(activeOrganizationId ?? null);
                }}
              >
                Install
              </Button>
            </div>
          </div>

          {/* Method 3: Personal access token · Create token */}
          <div
            className={cn(
              "rounded-lg border p-3 text-xs",
              patActive ? "border-accent/50 bg-selected/40" : "border-hairline bg-well/40",
            )}
            data-testid="github-pat-method"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-medium text-foreground">Personal access token</span>
                  {patActive && (
                    <span className="inline-flex items-center gap-1 text-2xs font-medium text-add">
                      <Check className="size-3" /> Active
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  A fine-grained token with Contents, Pull requests and Checks access. Stored in {secretStoreThe}.
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                className="shrink-0"
                onClick={() => void openExternalWebUrl(GITHUB_CREATE_PAT_URL)}
              >
                Create token <ExternalLink className="size-3" />
              </Button>
            </div>

            {patActive && identity?.login && (
              <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-hairline bg-background/70 px-2.5 py-2" data-testid="github-pat-account">
                <div className="flex min-w-0 items-center gap-1.5 text-xs">
                  <KeyRound className="size-3.5 shrink-0 text-add" />
                  <span className="truncate">
                    Signed in as <strong className="font-medium text-foreground">{identity.login}</strong>
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy !== null}
                    onClick={() => {
                      setShowPatInput((v) => !v);
                      setError(null);
                    }}
                  >
                    Replace
                  </Button>
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy !== null}
                    onClick={() => void removeToken()}
                  >
                    {busy === "remove" ? <ProcessingMark tone="current" decorative className="size-3" /> : <Trash2 className="size-3" />}
                    Remove token
                  </Button>
                </div>
              </div>
            )}

            {(!patActive || showPatInput) && (
              <form
                className="mt-2.5 flex items-center gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  void saveToken();
                }}
              >
                <input
                  type="password"
                  aria-label="GitHub personal access token"
                  value={token}
                  onChange={(event) => {
                    setToken(event.target.value);
                    if (error) setError(null);
                  }}
                  placeholder="github_pat_… or ghp_…"
                  autoComplete="off"
                  spellCheck={false}
                  className="h-8 min-w-0 flex-1 rounded-md border border-hairline bg-background px-2.5 font-mono text-xs outline-none placeholder:text-faint focus-visible:border-ring"
                />
                <Button size="sm" type="submit" disabled={busy !== null || !token.trim()}>
                  {busy === "save" ? <ProcessingMark tone="current" decorative className="size-3.5" /> : null}
                  Save token
                </Button>
              </form>
            )}
          </div>
        </div>

        {error && (
          <p role="alert" className="mt-3 text-xs text-destructive">
            {error}
          </p>
        )}
        {notice && (
          <p role="status" className="mt-3 text-xs text-add">
            {notice}
          </p>
        )}

        <div className="mt-4 flex justify-end">
          <Button size="sm" variant="outline" onClick={onClose}>
            Done
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
