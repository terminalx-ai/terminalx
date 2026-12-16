import { fileManager } from "@/lib/platform";
import { useSettingsLeaveGuard } from "./settingsLeaveGuard";
import { useEffect, useState, type ReactNode } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { ChevronDown, CircleCheck, Copy, FileJson, FileTerminal, Folder, FolderOpen, GitBranch, KeyRound, RefreshCw, RotateCcw, Settings2, TriangleAlert, Trash2, Zap } from "@/icons";
import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { api, errorMessage } from "@/lib/api";
import { cn } from "@/lib/cn";
import { copyText } from "@/lib/clipboard";
import { shortPath } from "@/lib/paths";
import { updateProject, useSessionStore } from "@/lib/sessions";
import type { Project } from "@/types/session";
import type { RepositoryFilesPreview } from "@/types/repositorySettings";
import { confirmRemoveProject, conversationLink } from "@/components/layout/SessionSidebar";
import { RegisteredSetting } from "./settingsRegistry";
import { MergedCleanupSettings } from "./MergedCleanupSettings";
import { RepositoryOrchestratorSettings, RepositorySwarmSettings } from "./OrchestratorSettings";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { RepositoryScriptsTab } from "./RepositoryScriptsTab";
import { SparseCheckoutRow } from "./SparseCheckoutRow";
import { RepositoryActionsPage } from "./RepositoryActionsPage";
import { RepositoryPreviewUrlsPage } from "./RepositoryPreviewUrlsPage";
import { RepositoryEnvironmentSettings } from "./RepositoryEnvironmentSettings";
import { RepositoryGitPage } from "./RepositoryGitPage";
import { ProjectIconRow } from "./ProjectIconPicker";
import { ProjectAgentAccounts } from "./ProjectAgentAccounts";
import { ProjectSettingsFiles } from "./SettingsFiles";

/** A project's pages, nested under it in the Settings sidebar (design 11.02, 11.09, 11.10). */
export type ProjectPage = "general" | "scripts" | "actions" | "environment" | "git" | "settingsFiles";
export const PROJECT_PAGES: readonly { page: ProjectPage; label: string; icon: LucideIcon }[] = [
  { page: "general", label: "General", icon: Settings2 },
  { page: "scripts", label: "Scripts", icon: FileTerminal },
  { page: "actions", label: "Actions", icon: Zap },
  { page: "environment", label: "Environment", icon: KeyRound },
  { page: "git", label: "Git", icon: GitBranch },
  { page: "settingsFiles", label: "Settings files", icon: FileJson },
];
/** A folder project has only General. */
export const projectPages = (project: Pick<Project, "kind">) => project.kind === "folder" ? PROJECT_PAGES.slice(0, 1) : PROJECT_PAGES;

/** The page a project's row lives on: Preview URLs, Files to copy, cleanup and the rest live on General (PRO-131). */
export function projectPageForRow(row: string | null | undefined): ProjectPage {
  if (row === "repositories.scripts") return "scripts";
  if (row === "repositories.actions" || row === "repositories.prompts") return "actions";
  if (row === "repositories.environment") return "environment";
  if (
    row === "repositories.defaultBaseBranch"
    || row === "repositories.remote"
    || row === "repositories.branchPrefix"
    || row === "repositories.removeWorkspaceBehavior"
  ) return "git";
  return "general";
}

const CARD_HEADING = "mb-2 text-xs font-medium text-foreground";
const CARD_CLASS = "divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40";
const DANGER_CARD_CLASS = "divide-y divide-hairline overflow-hidden rounded-xl border border-destructive/30 bg-veil-card/40";
const PROJECT_ACCOUNTS_CARD_CLASS = cn(
  CARD_CLASS,
  "[&>[aria-labelledby='project-agent-accounts']]:border-b-0 [&>[aria-labelledby='project-agent-accounts']]:px-4 [&>[aria-labelledby='project-agent-accounts']]:py-3.5",
);

export function RepositoriesTab({ projectPath, page = "general" }: { projectPath?: string; page?: ProjectPage }) {
  const { projects } = useSessionStore();
  const project = projects.find((project) => !project.archived && project.path === projectPath);
  const orchestratorRuns = useExperimentalSettings()?.orchestratorRuns === true;
  if (!project) return <p className="text-sm text-muted-foreground">Choose a project to view its settings.</p>;
  // A folder project has its icon and default account too (#980): shown only once an agent has several.
  if (project.kind === "folder") return (
    <div className="flex flex-col gap-6">
      <section aria-label="Project">
        <h3 className={CARD_HEADING}>Project</h3>
        <div className={PROJECT_ACCOUNTS_CARD_CLASS}>
          <RegisteredSetting setting="repositories.icon" instance={project.path}><ProjectIconRow project={project} /></RegisteredSetting>
          <ProjectAgentAccounts projectPath={project.path} />
        </div>
      </section>
      <section aria-label="Cleanup">
        <h3 className={CARD_HEADING}>Cleanup</h3>
        <div className={CARD_CLASS}>
          <MergedCleanupSettings projectPath={project.path} />
        </div>
      </section>
      <RemoveProjectSection project={project} />
    </div>
  );
  const general = page === "general";
  return <>
    {general && <RepositorySettingsPage key={project.path} project={project} />}
    {page === "scripts" && <RepositoryScriptsTab projectPath={project.path} />}
    {page === "actions" && <RegisteredSetting setting="repositories.actions" instance={project.path}><div><RepositoryActionsPage key={project.path} header={false} projectPath={project.path} /></div></RegisteredSetting>}
    {page === "environment" && <RegisteredSetting setting="repositories.environment" instance={project.path}><div><RepositoryEnvironmentSettings key={project.path} projectPath={project.path} /></div></RegisteredSetting>}
    {page === "git" && <RepositoryGitPage key={project.path} project={project} />}
    {page === "settingsFiles" && <ProjectSettingsFiles key={project.path} projectPath={project.path} />}
    <div hidden={!general} className="mt-6 flex flex-col gap-6">
      <section aria-label="Cleanup">
        <h3 className={CARD_HEADING}>Cleanup</h3>
        <div className={CARD_CLASS}>
          <MergedCleanupSettings projectPath={project.path} />
        </div>
      </section>
      <section aria-label="Swarm">
        <h3 className={CARD_HEADING}>Swarm</h3>
        <div className={CARD_CLASS}>
          <div className="px-4 py-3.5"><RepositorySwarmSettings projectPath={project.path} /></div>
        </div>
      </section>
      {orchestratorRuns && (
        <section aria-label="Orchestrator">
          <h3 className={CARD_HEADING}>Orchestrator</h3>
          <div className={CARD_CLASS}>
            <div className="px-4 py-3.5"><RepositoryOrchestratorSettings projectPath={project.path} /></div>
          </div>
        </section>
      )}
      <RemoveProjectSection project={project} />
    </div>
  </>;
}

/** The last card of General (design 11.02): Danger Zone with the sidebar menu's Remove project. */
function RemoveProjectSection({ project }: { project: Project }) {
  const store = useSessionStore();
  const remove = () => {
    const chatsPath = store.chatsPath ? canon(store.chatsPath) : null;
    const sessions = (store.sessions ?? []).filter((session) => {
      if (session.archived) return false;
      const link = conversationLink(session, store.projects, chatsPath, store.workspaces);
      return !!link && canon(link.path) === canon(project.path);
    });
    void confirmRemoveProject({ path: project.path, name: project.name, project, sessions, archived: [], branches: {} });
  };
  return (
    <section aria-label="Danger Zone">
      <h3 className={CARD_HEADING}>Danger Zone</h3>
      <div className={DANGER_CARD_CLASS}>
        <ProjectRow
          title="Remove project"
          description={`Takes ${project.name} out of TerminalX and archives its conversations. The folder on disk stays.`}
          action={<Button size="sm" variant="danger" onClick={remove}><Trash2 />Remove project</Button>}
        />
      </div>
    </section>
  );
}

const canon = (path: string) => path.replace(/\/+$/, "");

/** One row inside a project card: a 14px title, a 12px description, an optional action on the right and content below. */
function ProjectRow({ title, description, action, children }: { title: string; description: ReactNode; action?: ReactNode; children?: ReactNode }) {
  return <div className="min-w-0 px-4 py-3.5">
    <div className="flex items-center gap-6">
      <div className="min-w-0 flex-1">
        <h4 className="text-sm font-medium text-foreground">{title}</h4>
        <div className="mt-0.5 text-xs leading-[18px] text-muted-foreground">{description}</div>
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </div>
    {children}
  </div>;
}

/** A folder shown as its path, with Show in Finder and Copy path in its menu. Read-only: never changed here. */
function PathMenu({ label, path, onError }: { label: string; path: string; onError: (error: unknown) => void }) {
  const run = (action: () => Promise<unknown>) => void action().catch(onError);
  return <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <button type="button" aria-label={`${label}: ${path}`} className="-ml-2 mt-1.5 inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-md px-2 font-mono text-xs text-muted-foreground outline-none hover:bg-veil-raised hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=open]:bg-veil-raised">
        <Folder aria-hidden className="size-3.5 shrink-0 text-faint" />
        <span className="truncate">{shortPath(path)}</span>
        <ChevronDown aria-hidden className="size-3 shrink-0 text-faint" />
      </button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start">
      <DropdownMenuItem onSelect={() => run(() => revealItemInDir(path))}><FolderOpen />Show in {fileManager}</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => run(() => copyText(path))}><Copy />Copy path</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
}

type PreviewPattern = RepositoryFilesPreview["patterns"][number];

/** Why a valid pattern matched nothing, as the preview says (PRO-131), as a sentence. */
function patternReason(item: PreviewPattern): string {
  return sentence(item.reason?.trim() || "No ignored files match");
}
const sentence = (text: string) => `${text.replace(/[.\s]+$/, "")}.`;

/** A project's General page (design 11.02): its paths, Preview URLs and Files to copy, one after another. */
export function RepositorySettingsPage({ project }: { project: Project }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [preview, setPreview] = useState<RepositoryFilesPreview | null>(null);
  const [previewed, setPreviewed] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState(() => crypto.randomUUID());
  const stored = (project.repositorySettings?.filesToCopy ?? []).join("\n");
  const text = draft ?? stored;

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    const timer = window.setTimeout(() => {
      api.repositoryFilesPreview(project.path, lines(text), snapshot).then((value) => {
        if (live) { setPreview(value); setPreviewed(text); setError(value.error ?? null); }
      }).catch((error) => {
        if (live) { setPreview(null); setPreviewed(null); setError(errorMessage(error)); }
      }).finally(() => { if (live) setLoading(false); });
    }, 200);
    return () => { live = false; window.clearTimeout(timer); };
  }, [project.path, text, snapshot]);

  const patterns: PreviewPattern[] = preview?.patterns ?? [];
  // Design 11.02 has no Save button. Leaving the field commits an edit; previewing
  // alone never changes the policy used by workspace creation. If validation is still
  // pending, only this exact draft may commit, and resuming editing cancels that intent.
  const valid = !loading && !!preview && !preview.error && !preview.fromIncludeFile && previewed === text && !patterns.some((item) => item.error);
  const [commit, setCommit] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Keep this editor mounted through validation and persistence, including a failed
  // save. The shared boundary covers project/page navigation and leaving Settings.
  const dirty = !preview?.fromIncludeFile && lines(text).join("\n") !== lines(stored).join("\n");
  useSettingsLeaveGuard(dirty || saving);
  useEffect(() => {
    if (!valid || commit === null || commit !== text || saving) return;
    setCommit(null);
    if (lines(commit).join("\n") === lines(stored).join("\n")) return;
    setSaving(true);
    setSaveError(null);
    updateProject(project.path, { repositorySettings: { ...project.repositorySettings, filesToCopy: lines(commit) } })
      .catch((cause) => setSaveError(errorMessage(cause)))
      .finally(() => setSaving(false));
  }, [valid, commit, text, stored, project.path, project.repositorySettings, saving]);

  const commitDraft = () => {
    if (draft !== null && !preview?.fromIncludeFile) setCommit(draft);
  };

  const report = (cause: unknown) => setError(errorMessage(cause));
  // Design 11.12: every pattern is valid and none matches an ignored file.
  const nothingMatches = !loading && !!preview && !preview.error && patterns.length > 0 && patterns.every((item) => !item.error && !item.matches.length);
  const recheck = () => setSnapshot(crypto.randomUUID());
  const matched = [...new Set(patterns.flatMap((item) => item.matches))];
  const matchCount = matched.length + patterns.reduce((total, item) => total + (item.omitted ?? 0), 0);
  const omitted = patterns.reduce((total, item) => total + (item.omitted ?? 0), 0);
  const failing = patterns.filter((item) => !item.error && !item.matches.length);
  const warn = <TriangleAlert aria-hidden className="mr-1 inline size-3 -translate-y-px text-warning" />;

  const [worktreeSaving, setWorktreeSaving] = useState(false);
  const [worktreeError, setWorktreeError] = useState<string | null>(null);
  const saveWorktreeDir = async (next: string | null) => {
    setWorktreeSaving(true);
    setWorktreeError(null);
    try {
      await updateProject(project.path, {
        repositorySettings: {
          ...project.repositorySettings,
          filesToCopy: project.repositorySettings?.filesToCopy ?? [],
          worktreeDir: next,
        },
      });
      setSnapshot(crypto.randomUUID());
    } catch (cause) {
      setWorktreeError(errorMessage(cause));
    } finally {
      setWorktreeSaving(false);
    }
  };
  const changeWorktreeDir = async () => {
    const selected = await openDialog({ directory: true, multiple: false, title: "Worktree folder" });
    if (typeof selected === "string" && selected.trim()) {
      await saveWorktreeDir(selected);
    }
  };
  const hasCustomWorktreeDir = !!project.repositorySettings?.worktreeDir?.trim();

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <section aria-label="Project">
        <h3 className={CARD_HEADING}>Project</h3>
        <div className={PROJECT_ACCOUNTS_CARD_CLASS}>
          <RegisteredSetting setting="repositories.icon" instance={project.path}>
            <ProjectIconRow project={project} />
          </RegisteredSetting>
          <RegisteredSetting setting="repositories.rootPath" instance={project.path}>
            <div className="outline-none"><ProjectRow title="Root path" description={<>{warn}Don’t move or delete this folder; remove the project here instead.</>}>
              <PathMenu label="Root path" path={project.path} onError={report} />
            </ProjectRow></div>
          </RegisteredSetting>
          {preview && <RegisteredSetting setting="repositories.workspacesPath" instance={project.path}>
            <div className="outline-none"><ProjectRow
              title="Worktree folder"
              description={<>{warn}New workspaces are created here. Remove workspaces in TerminalX rather than deleting folders.</>}
              action={<>
                <Button type="button" size="sm" variant="outline" disabled={worktreeSaving} onClick={() => void changeWorktreeDir()}>Change…</Button>
                {hasCustomWorktreeDir && <Button type="button" size="sm" variant="ghost" disabled={worktreeSaving} onClick={() => void saveWorktreeDir(null)}><RotateCcw />Reset</Button>}
              </>}
            >
              <PathMenu label="Worktree folder" path={preview.workspacesPath} onError={report} />
              {worktreeError && <p role="alert" className="mt-1.5 text-xs text-destructive">{worktreeError}</p>}
            </ProjectRow></div>
          </RegisteredSetting>}
          <ProjectAgentAccounts projectPath={project.path} />
        </div>
      </section>

      <section aria-label="Workspace Setup">
        <h3 className={CARD_HEADING}>Workspace Setup</h3>
        <div className={CARD_CLASS}>
          <RegisteredSetting setting="repositories.sparseCheckout" instance={project.path}><SparseCheckoutRow project={project} /></RegisteredSetting>
          <RegisteredSetting setting="repositories.previewUrls" instance={project.path}>
            <div className="px-4 py-3.5"><RepositoryPreviewUrlsPage projectPath={project.path} /></div>
          </RegisteredSetting>
          <RegisteredSetting setting="repositories.filesToCopy" instance={project.path}>
            <section aria-label="Files to copy" className="px-4 py-3.5">
              <h4 className="text-sm font-medium text-foreground"><label htmlFor="repository-copy-patterns">Files to copy</label></h4>
          <p className="mt-0.5 text-xs leading-[18px] text-muted-foreground">Ignored files copied into each new workspace, one pattern per line.</p>
          {preview?.fromIncludeFile && <p role="status" className="mt-1 text-xs text-muted-foreground">Patterns come from this repository's .worktreeinclude</p>}
          <textarea
            id="repository-copy-patterns"
            className={cn("mt-2.5 min-h-[66px] w-full rounded-md border bg-well px-3 py-2 font-mono text-xs leading-5 outline-none focus-visible:ring-2 focus-visible:ring-ring/40", nothingMatches ? "border-warning/60" : "border-border")}
            rows={Math.min(Math.max(lines(text).length + 1, 3), 10)}
            placeholder={".env*\nconfig/local/**"}
            spellCheck={false}
            value={preview?.fromIncludeFile ? patterns.map((item) => item.pattern).join("\n") : text}
            readOnly={(draft === null && !preview && loading) || !!preview?.fromIncludeFile}
            aria-describedby="repository-copy-commit-help"
            // Set while this edit holds Settings (the leave guard above): unsaved, or its save not yet ended. Nothing
            // else draws that, and a click to leave before it ends is refused (scripts/webkit/project-settings.mjs).
            data-unsaved={dirty || saving ? "" : undefined}
            onFocus={() => setCommit(null)}
            onBlur={commitDraft}
            onChange={(event) => { setDraft(event.target.value); setCommit(null); }}
          />
          {!preview?.fromIncludeFile && <p id="repository-copy-commit-help" className="mt-1 text-xs text-muted-foreground">Changes save when you leave this field after validation. New workspaces use the last saved patterns.</p>}
          {saveError && <div className="mt-2">
            <p role="alert" className="text-sm text-destructive">{saveError}</p>
            {!preview?.fromIncludeFile && <Button size="sm" variant="outline" className="mt-2" disabled={saving} onClick={commitDraft}>Retry save</Button>}
          </div>}
          {preview?.warning && <p role="status" className="mt-2 text-xs text-warning">{preview.warning}</p>}
          {patterns.filter((item) => item.error).map((item, index) => (
            <p key={`${index}:${item.pattern}`} role="alert" className="mt-2 break-words text-xs text-destructive"><span className="font-mono">{item.pattern}</span>: {item.error}</p>
          ))}
          {loading ? <p role="status" className="mt-2 text-xs text-muted-foreground">Updating preview…</p> : nothingMatches ? <>
            <div className="mt-2 flex items-center gap-2 text-xs text-warning">
              <TriangleAlert aria-hidden className="size-3.5 shrink-0" />
              {/* Amber, mixed toward the text colour so it reads at 4.5:1 on the light theme too. */}
              <p role="status" className="text-[color-mix(in_oklab,var(--color-warning)_60%,var(--color-foreground))]">No ignored files match these patterns</p>
              <button type="button" onClick={recheck} className="ml-auto flex items-center gap-1 rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40"><RefreshCw aria-hidden className="size-3" />Check again</button>
            </div>
            <p aria-label="Why each pattern matched nothing" className="mt-2 break-words rounded-md bg-well px-3 py-2 text-xs leading-[18px] text-muted-foreground hairline">
              {preview!.ignoredChecked != null && <>Checked {preview!.ignoredChecked.toLocaleString("en-US")} ignored {preview!.ignoredChecked === 1 ? "file" : "files"} in <span className="font-mono text-xs">{shortPath(preview!.rootPath)}</span>. </>}
              {patterns.map((item, index) => <span key={`${index}:${item.pattern}`}><span className="font-mono text-xs text-foreground">{item.pattern}</span>: {patternReason(item)} </span>)}
              Patterns are globs from the project root: <span className="font-mono text-xs">.env</span> matches only the root, <span className="font-mono text-xs">**/.env</span> any folder.
            </p>
          </> : preview && !preview.error && <>
            <div className="mt-2 flex items-center gap-2 text-xs text-muted-foreground">
              {patterns.length ? <><CircleCheck aria-hidden className={cn("size-3.5 shrink-0", matchCount ? "text-add" : "text-faint")} />
                <span role="status">{matchCount.toLocaleString("en-US")} ignored {matchCount === 1 ? "file matches" : "files match"}</span></>
                : <span role="status">No patterns. No files will be copied.</span>}
              <Button variant="ghost" size="icon-xs" aria-label="Refresh preview" className="ml-auto text-faint" onClick={recheck}><RefreshCw /></Button>
            </div>
            {matched.length > 0 && <ul aria-label="Matching ignored files" className="mt-1.5 flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
              {matched.map((path) => <li key={path} className="inline-flex h-6 max-w-full items-center truncate rounded bg-veil-strong px-1.5 font-mono text-xs text-muted-foreground">{path}</li>)}
            </ul>}
            {omitted > 0 && <p className="mt-1.5 text-xs text-muted-foreground">{omitted} more {omitted === 1 ? "match" : "matches"} omitted from preview.</p>}
            {failing.length > 0 && <ul aria-label="Patterns that match nothing" className="mt-1.5 flex flex-col gap-0.5">
              {failing.map((item, index) => <li key={`${index}:${item.pattern}`} className="break-words text-xs text-muted-foreground"><span className="font-mono text-foreground">{item.pattern}</span>: {patternReason(item)}</li>)}
            </ul>}
          </>}
          {!loading && (!preview || preview.error) && <Button size="sm" variant="outline" className="mt-2" onClick={recheck}>Refresh preview</Button>}
        </section>
      </RegisteredSetting>
        </div>
      </section>
      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
    </div>
  );
}

function lines(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter(Boolean);
}
