import { useEffect, useMemo, useState } from "react";
import { FolderGit2, Lock } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { normalizeRepositoryIdentity } from "@terminalx/portable/repositoryIdentity";
import { ErrorDetails } from "@/components/cloud/ErrorDetails";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/page";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api, type CloudSelectedRepositories } from "@/lib/api";
import { NO_AUTOCORRECT_INPUT_PROPS } from "@/lib/autocorrect";
import { blankIdentity, cloudOrgArg, getCloudCatalog, placeCloudProjects, setCloudRepositories } from "@/lib/cloudCatalog";
import { errorCode } from "@/lib/cloudTerminals";
import { getPrefs, setPrefs } from "@/lib/prefs";
import { startCloudSessionIn } from "@/lib/sessions";
import { useAccount } from "@/lib/account";
import { NEW_SESSION_ADMIN_REASON } from "@/lib/cloudCollab";
import { mayStartCloudSessions } from "@/lib/multiOrg";
import { openOrganizationSettings } from "@/lib/settingsLinks";
import { cloudProjectKey } from "@/types/target";

/**
 * "+ Add project" on an organization's header (PRO-23): a repository the
 * organization selected for cloud workspaces, or a blank project with no
 * repository. Adding either only remembers it in prefs; nothing is created
 * or spent until a session starts in it.
 */

function identityOf(repository: { cloneUrl: string | null; fullName: string }): string | null {
  return normalizeRepositoryIdentity(repository.cloneUrl) ?? normalizeRepositoryIdentity(`github.com/${repository.fullName}`);
}

export function AddRepositoryDialog({ orgId, orgName, onClose }: { orgId: string; orgName: string; onClose: () => void }) {
  const [result, setResult] = useState<CloudSelectedRepositories | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let live = true;
    setError(null);
    api
      .cloudWorkspaceRepositories(cloudOrgArg(orgId))
      .then((value) => {
        if (!live) return;
        setResult(value);
        // Fresher than the catalog's copy: the project added from it shows at once.
        if (value.configured) setCloudRepositories(orgId, value.repositories);
      })
      .catch((e: unknown) => live && setError(errorCode(e)));
    return () => {
      live = false;
    };
  }, [orgId, tries]);

  // What the sidebar already shows: projects with workspaces, and those added before.
  const shown = useMemo(() => {
    const org = getCloudCatalog().orgs[orgId];
    const prefs = getPrefs();
    const placed = placeCloudProjects(org ?? { orgId, workspaces: [], repositories: null }, getCloudCatalog().createMemory, { added: prefs.cloudProjects[orgId] });
    return new Set(placed.projects.map((project) => project.identity));
  }, [orgId, result]);

  const notConnected = error === "github_app_not_configured" || (result !== null && !result.configured);
  const repositories = (result?.repositories ?? []).filter((repository) => repository.fullName.toLowerCase().includes(filter.trim().toLowerCase()));

  // GitHub is on the organization's own page in Settings (PRO-107).
  const openGithubSettings = (
    <div>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          onClose();
          openOrganizationSettings(orgId);
        }}
      >
        Open {orgName}'s settings
      </Button>
    </div>
  );

  const add = (identity: string) => {
    const prefs = getPrefs();
    const current = prefs.cloudProjects[orgId] ?? [];
    if (!current.includes(identity)) setPrefs({ cloudProjects: { ...prefs.cloudProjects, [orgId]: [...current, identity] } });
    onClose();
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-testid="cloud-add-repository">
        <DialogHeader>
          <DialogTitle>Add a project from a repository</DialogTitle>
          <DialogDescription>Repositories {orgName} selected for cloud VMs. Adding one creates nothing until you start a session in it.</DialogDescription>
        </DialogHeader>
        {notConnected ? (
          <div className="flex flex-col gap-3 text-body" data-testid="cloud-github-not-connected">
            <p>The GitHub App is not connected for {orgName}, so cloud VMs cannot reach any repository yet.</p>
            <p className="text-support text-muted-foreground">An owner or admin installs it and chooses repositories on {orgName}'s page in Settings → Organizations, under GitHub, or in the {orgName} console. You can still start a blank project with “New project…”.</p>
            {openGithubSettings}
          </div>
        ) : error ? (
          <Notice tone="failed" title="The repositories could not be read" action={<Button size="sm" variant="secondary" onClick={() => setTries((count) => count + 1)}>Try again</Button>}>
            Nothing was changed.
            <ErrorDetails>{error}</ErrorDetails>
          </Notice>
        ) : !result ? (
          <p className="flex items-center gap-2 text-body text-muted-foreground">
            <ProcessingMark tone="current" decorative className="size-4" /> Reading repositories…
          </p>
        ) : result.repositories.length === 0 ? (
          <div className="flex flex-col gap-3" data-testid="cloud-no-repositories">
            <p className="text-body text-muted-foreground">No repositories are selected for {orgName}. Choose them on {orgName}'s page in Settings → Organizations, under GitHub.</p>
            {openGithubSettings}
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <input
              autoFocus
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Filter repositories"
              aria-label="Filter repositories"
              {...NO_AUTOCORRECT_INPUT_PROPS}
              className="h-8 rounded-md bg-well px-2 text-body outline-none focus:ring-2 focus:ring-ring/40"
            />
            <ul className="max-h-72 overflow-y-auto scrollbar-thin" role="listbox" aria-label="Repositories">
              {repositories.map((repository) => {
                const identity = identityOf(repository);
                const usable = !!identity && !!repository.cloneUrl && repository.state === "accessible";
                const already = !!identity && shown.has(identity);
                return (
                  <li key={repository.fullName}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={false}
                      disabled={!usable || already}
                      onClick={() => identity && add(identity)}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-body hover:bg-veil-raised disabled:opacity-50"
                    >
                      <FolderGit2 className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate">{repository.fullName}</span>
                      {repository.private && <Lock className="size-3 shrink-0 text-faint" aria-label="Private" />}
                      <span className="shrink-0 text-support text-faint">{already ? "Added" : !usable ? (repository.reason ?? repository.state) : ""}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

const NAME_MAX = 80;

export function NewBlankProjectDialog({ orgId, orgName, onClose }: { orgId: string; orgName: string; onClose: () => void }) {
  const [name, setName] = useState("");
  const { status } = useAccount();
  const mayStart = mayStartCloudSessions(status, orgId);
  const trimmed = name.trim();
  const taken = useMemo(() => {
    if (!trimmed) return false;
    const org = getCloudCatalog().orgs[orgId];
    const identity = blankIdentity(trimmed);
    return (getPrefs().cloudBlankProjects[orgId] ?? []).some((other) => blankIdentity(other) === identity) || !!org?.workspaces.some((item) => blankIdentity(item.workspace.name) === identity && !item.workspace.repositories?.length);
  }, [orgId, trimmed]);
  const problem = !trimmed ? null : [...trimmed].length > NAME_MAX ? `At most ${NAME_MAX} characters.` : taken ? "A project with this name already exists; open it from the sidebar." : null;

  const create = () => {
    if (!trimmed || problem) return;
    const prefs = getPrefs();
    const current = prefs.cloudBlankProjects[orgId] ?? [];
    setPrefs({ cloudBlankProjects: { ...prefs.cloudBlankProjects, [orgId]: [...current, trimmed] } });
    onClose();
    // The next step is its first session; the form spends nothing until Start.
    // For a member it only focuses the new project: starting a cloud session
    // is an owner's or admin's (`startCloudSessionIn` decides).
    startCloudSessionIn(cloudProjectKey(orgId, blankIdentity(trimmed)));
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent data-testid="cloud-new-blank-project">
        <DialogHeader>
          <DialogTitle>New project in {orgName} cloud</DialogTitle>
          <DialogDescription>
            A project with no repository: an empty folder on a cloud VM, set up with Git so changes can be tracked. Its VM is created when you start its first session.
          </DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            create();
          }}
        >
          <input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="scratch"
            aria-label="Project name"
            className="h-8 w-full rounded-md bg-well px-2 text-body outline-none focus:ring-2 focus:ring-ring/40"
          />
          {problem && <p className="mt-1 text-body text-destructive">{problem}</p>}
          {mayStart === false && (
            <p className="mt-2 text-support text-muted-foreground" role="note" data-testid="cloud-start-locked">
              {NEW_SESSION_ADMIN_REASON}. The project is added to your sidebar; an owner or admin starts its first session.
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="accent" size="sm" disabled={!trimmed || !!problem}>
              Add project
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
