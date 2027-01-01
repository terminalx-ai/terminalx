import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { homeShort, useHome } from "@/lib/homePath";
import { isWindowsPath } from "@/lib/paths";
import { ghInstallCommand } from "@/lib/ghInstall";
import type { LucideIcon } from "lucide-react";
import { Atom, Bot, Check, File, Folder, FolderGit2, Lock } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { AddProjectDialog, PROJECT_FIELD } from "@/components/project/AddProjectDialog";
import { DialogFooter } from "@/components/ui/dialog";
import { Kbd } from "@/components/ui/tooltip";
import { bindingText } from "@/lib/shortcuts";
import { cn } from "@/lib/cn";
import { NO_AUTOCORRECT_INPUT_PROPS } from "@/lib/autocorrect";
import { setPrefs, usePrefs } from "@/lib/prefs";
import {
  attachProject,
  chooseProjectsDir,
  DEFAULT_TEMPLATE,
  openProjectStart,
  projectStart,
  requestTemplateSettings,
  startFailure,
  useProjectStartDialog,
  type CloneProgress,
  type GithubRepositories,
  type ProjectTemplate,
  type StartFailure,
} from "@/lib/projectStart";
import { dismissProjectAdded } from "@/lib/projectAdded";
import { setupGuideUp } from "@/lib/quickSetup";
import { relativeTime } from "@/lib/time";


/** Mounted once (AppShell): "Add a project", on whichever of its ways in was asked for. */
export function ProjectStartDialogHost() {
  const dialog = useProjectStartDialog();
  // The notice about the last project added is done with once the reader starts another: it would sit over this dialog's buttons.
  useEffect(() => {
    if (dialog) dismissProjectAdded();
  }, [dialog]);
  if (!dialog) return null;
  return (
    <AddProjectDialog mode={dialog} onMode={openProjectStart} onClose={close}>
      {dialog === "github" ? <CloneForm /> : dialog === "quick" ? <NewProjectForm /> : null}
    </AddProjectDialog>
  );
}

const close = () => openProjectStart(null);

function newId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
}

/** The folder a clone of `source` is named after, as the backend names it. */
function repositoryName(source: string): string {
  const last = source.trim().replace(/\/+$/, "").split(/[/:]/).pop() ?? "";
  return last.replace(/\.git$/, "");
}

/** A repository URL or `owner/name`, by its shape; the backend decides whether it is valid. */
function looksLikeSource(text: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:\/\/\S+|[\w.-]+@[\w.-]+:\S+|[\w.-]+\/[\w.-]+)$/i.test(text.trim());
}

/** The folder projects go in: the one used last, else the backend's suggestion. */
function useProjectsDir(): [string | null, (dir: string) => void] {
  const prefs = usePrefs();
  const [dir, setDir] = useState<string | null>(prefs.projectsDir);
  useEffect(() => {
    if (dir) return;
    let live = true;
    void projectStart.defaults(null).then((defaults) => live && setDir((current) => current ?? defaults.projectsDir)).catch(() => {});
    return () => {
      live = false;
    };
  }, [dir]);
  return [dir, setDir];
}

/** Where it goes, in one line: the whole path it gets, and a way to put it elsewhere. */
function Destination({ label, dir, target, disabled, onChange }: { label: string; dir: string | null; target: string | null; disabled?: boolean; onChange: (dir: string) => void }) {
  const home = useHome();
  const windows = dir !== null && isWindowsPath(dir);
  const parent = dir?.replace(windows ? /[\\/]+$/ : /\/+$/, "") ?? null;
  const shown = parent === null ? null : homeShort(parent, home);
  const separator = windows ? "\\" : "/";
  return (
    <div className="flex min-w-0 items-center gap-1.5 text-support text-muted-foreground">
      <span className="shrink-0">{label}</span>
      {/* The folder gives way first: the name the project gets stays in view at the end of a long path. */}
      <output aria-label={label} className="flex min-w-0 font-mono text-foreground" title={parent === null ? undefined : target ? `${parent}${separator}${target}` : parent} data-testid="start-destination">
        {shown === null ? "…" : <>
          <span className="min-w-0 truncate">{target ? `${shown}${shown.startsWith("~") ? "/" : separator}` : shown}</span>
          {target && <span className="max-w-[60%] shrink-0 truncate">{target}</span>}
        </>}
      </output>
      <Button size="xs" variant="ghost" className="shrink-0" disabled={disabled} aria-label="Change folder" onClick={() => void chooseProjectsDir(dir).then((chosen) => chosen && onChange(chosen)).catch(() => {})}>Change…</Button>
    </div>
  );
}

function FailureNote({ failure }: { failure: StartFailure }) {
  // The first line says what happened; the rest is what Git wrote.
  const [summary, ...detail] = failure.message.split("\n");
  return (
    <div role="alert" data-tone="failed" className="tx-notice rounded-xl px-3 py-2 text-body text-destructive" data-failure={failure.code}>
      <div>{summary}</div>
      {detail.length > 0 && <pre className="mt-1 max-h-24 overflow-auto whitespace-pre-wrap font-mono text-code opacity-80">{detail.join("\n")}</pre>}
    </div>
  );
}

type CloneState =
  | { phase: "idle"; failure?: StartFailure; canceled?: boolean }
  | { phase: "cloning"; id: string; progress: CloneProgress | null }
  | { phase: "existing"; path: string };

/**
 * Clone: one field that finds among the reader's repositories (listed by the
 * backend through `gh`) and takes any Git address as well, and where it goes.
 * The project is attached only once the clone is whole.
 */
function CloneForm() {
  const [repositories, setRepositories] = useState<GithubRepositories | null>(null);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<string | null>(null);
  const [dir, setDir] = useProjectsDir();
  const [state, setState] = useState<CloneState>({ phase: "idle" });
  const cloning = useRef<string | null>(null);
  // Closed dialogs attach nothing: a clone that outlived its cancel is left unopened.
  const alive = useRef(true);

  const load = () => {
    setRepositories(null);
    void projectStart
      .githubRepositories()
      .then(setRepositories)
      .catch((cause) => setRepositories({ status: "failed", message: startFailure(cause).message }));
  };
  useEffect(load, []);
  // Closed mid-clone (Escape, the close button): the clone is stopped, not left running unseen.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (cloning.current) void projectStart.cancelClone(cloning.current).catch(() => {});
    };
  }, []);

  const listed = repositories?.status === "ready" ? repositories.repositories : [];
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? listed.filter((repository) => `${repository.nameWithOwner} ${repository.description ?? ""}`.toLowerCase().includes(needle)) : listed;
  }, [listed, query]);

  // Typing takes a pick back, so what is typed or picked last is what is cloned. An address that is not in the list is
  // offered as it stands, also while it narrows the list to others.
  const typed = looksLikeSource(query) && !listed.some((repository) => repository.nameWithOwner.toLowerCase() === query.trim().toLowerCase()) ? query.trim() : "";
  const source = picked || (looksLikeSource(query) ? query.trim() : "");
  // Nothing about the clone changes while it runs, or while the answer about an existing one is on screen.
  const busy = state.phase !== "idle";

  const open = async (path: string) => {
    if (dir) setPrefs({ projectsDir: dir });
    await attachProject(path);
    close();
  };

  const clone = async () => {
    if (!source || !dir || busy) return;
    const id = newId();
    cloning.current = id;
    setState({ phase: "cloning", id, progress: null });
    const stop = await projectStart.onCloneProgress(id, (progress) => setState((current) => (current.phase === "cloning" && current.id === id ? { ...current, progress } : current)));
    if (!alive.current) return stop();
    try {
      const outcome = await projectStart.clone(id, source, dir);
      cloning.current = null;
      if (!alive.current) return;
      if (outcome.existing) setState({ phase: "existing", path: outcome.path });
      else await open(outcome.path);
    } catch (cause) {
      cloning.current = null;
      if (!alive.current) return;
      const failure = startFailure(cause);
      setState(failure.code === "canceled" ? { phase: "idle", canceled: true } : { phase: "idle", failure });
    } finally {
      stop();
    }
  };

  const openExisting = async (path: string) => {
    try {
      await open(path);
    } catch (cause) {
      setState({ phase: "idle", failure: startFailure(cause) });
    }
  };

  return (
    <div>
        <div className="flex flex-col gap-3">
          {repositories && repositories.status !== "ready" && (
            <div role="note" data-tone="attention" className="tx-notice rounded-xl px-3 py-2 text-body" data-testid="start-gh-unavailable" data-gh={repositories.status}>
              <div className="font-medium text-foreground">
                {repositories.status === "missing" ? "The GitHub CLI (gh) is not installed" : repositories.status === "signed-out" ? "The GitHub CLI (gh) is not signed in" : "Your repositories could not be listed"}
              </div>
              <p className="mt-0.5 text-muted-foreground">
                {repositories.status === "missing" ? (
                  <>{ghInstallCommand() ? <>Install it with <code className="font-mono">{ghInstallCommand()}</code></> : <>Install <code className="font-mono">gh</code> from cli.github.com</>} to pick from your repositories. </>
                ) : repositories.status === "signed-out" ? (
                  <>Run <code className="font-mono">gh auth login</code> in a terminal to pick from your repositories. </>
                ) : (
                  <>{repositories.message} </>
                )}
                An address still works: it is cloned with the Git sign-in already on this computer.
              </p>
              <Button size="xs" variant="secondary" className="mt-1.5" onClick={load}>
                Check again
              </Button>
            </div>
          )}
          <div>
            <label htmlFor="start-github-url" className="mb-1.5 block text-body font-medium">Repository</label>
            <input
              id="start-github-url"
              autoFocus
              value={query}
              onChange={(event) => { setQuery(event.target.value); setPicked(null); }}
              onKeyDown={(event) => event.key === "Enter" && source && void clone()}
              placeholder={repositories?.status === "ready" ? "Find yours, or paste an address" : "owner/name or https://…"}
              {...NO_AUTOCORRECT_INPUT_PROPS}
              disabled={busy}
              className={PROJECT_FIELD}
            />
            {repositories === null ? (
              <div role="status" className="tx-late mt-1.5 flex h-44 items-center justify-center gap-2 text-support text-muted-foreground">
                <ProcessingMark tone="current" decorative className="size-3.5" /> Loading your repositories…
              </div>
            ) : repositories.status === "ready" && (<>
              <div role="listbox" aria-label="Your repositories" className="-mx-1 mt-1.5 h-[clamp(4rem,calc(100dvh-26rem),11rem)] overflow-y-auto px-1 scrollbar-thin">
                {typed && <Choice selected={!picked} disabled={busy} onPick={() => setPicked(null)} onOpen={() => void clone()}><span className="min-w-0 flex-1 truncate">Clone <span className="font-mono">{typed}</span></span></Choice>}
                {shown.map((repository) => (
                  <Choice key={repository.nameWithOwner} selected={source === repository.nameWithOwner} disabled={busy} onPick={() => setPicked(repository.nameWithOwner)} onOpen={() => void clone()}>
                    <span className="min-w-0 flex-1 truncate">{repository.nameWithOwner}</span>
                    {repository.isPrivate && <Lock className="size-3 shrink-0 text-faint" aria-label="Private" />}
                    {repository.pushedAt && <span className="shrink-0 text-support text-faint tabular-nums">{relativeTime(repository.pushedAt)}</span>}
                  </Choice>
                ))}
                {shown.length === 0 && !typed && (
                  <div className="px-2 py-3 text-support text-faint">{listed.length ? "No repository matches. An address works too." : "No repositories found for your account."}</div>
                )}
              </div>
              {repositories.truncated && <p className="mt-1 text-support text-faint">Your {listed.length} most recently pushed. Paste an address for any other.</p>}
            </>)}
          </div>

          <Destination label="Goes into" dir={dir} target={source ? repositoryName(source) : null} disabled={busy} onChange={setDir} />

          {state.phase === "cloning" && <CloneProgressBar progress={state.progress} />}
          {state.phase === "idle" && state.failure && <FailureNote failure={state.failure} />}
          {state.phase === "idle" && state.canceled && (
            <div role="status" className="text-support text-muted-foreground">
              Clone canceled. Nothing was added.
            </div>
          )}
          {state.phase === "existing" && (
            <div role="status" className="tx-notice rounded-xl px-3 py-2 text-body" data-testid="start-already-cloned">
              This repository is already cloned at <span className="font-mono">{state.path}</span>. Open it instead?
            </div>
          )}
        </div>

        <DialogFooter>
          {state.phase === "cloning" ? (
            <Button variant="secondary" onClick={() => void projectStart.cancelClone(state.id).catch(() => {})}>
              Cancel clone
            </Button>
          ) : state.phase === "existing" ? (
            <>
              <Button variant="ghost" onClick={() => setState({ phase: "idle" })}>
                Back
              </Button>
              <Button variant="accent" onClick={() => void openExisting(state.path)}>
                Open it
              </Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={close}>
                Cancel
              </Button>
              <Button data-project-submit="" variant="accent" disabled={!source || !dir} onClick={() => void clone()}>
                {state.failure ? "Try again" : "Clone"}
              </Button>
            </>
          )}
        </DialogFooter>
    </div>
  );
}

function Choice({ selected, disabled, onPick, onOpen, children }: { selected: boolean; disabled: boolean; onPick: () => void; onOpen: () => void; children: ReactNode }) {
  return (
    <button type="button" role="option" aria-selected={selected} disabled={disabled} onClick={onPick} onDoubleClick={onOpen}
      className={cn("flex h-8 w-full items-center gap-2 rounded-lg px-2 text-start text-body outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45", selected ? "bg-(--control-hover) text-foreground" : "hover:bg-(--control)")}>
      <FolderGit2 aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />{children}
    </button>
  );
}

function CloneProgressBar({ progress }: { progress: CloneProgress | null }) {
  const percent = progress?.percent ?? null;
  const label = progress ? progress.stage : "Connecting";
  return (
    <div data-testid="start-clone-progress">
      <div className="mb-1 flex items-center gap-2 text-support text-muted-foreground" role="status">
        <ProcessingMark tone="current" decorative className="size-3.5" />
        <span className="min-w-0 flex-1 truncate">{label}…</span>
        {percent !== null && <span className="tabular-nums">{percent}%</span>}
      </div>
      <div
        role="progressbar"
        aria-label="Clone progress"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        aria-valuetext={percent === null ? label : `${label}, ${percent}%`}
        className="h-1.5 overflow-hidden rounded-full bg-well"
      >
        <div className={cn("h-full rounded-full bg-accent transition-[width]", percent === null && "w-1/4 animate-pulse-soft")} style={percent === null ? undefined : { width: `${percent}%` }} />
      </div>
    </div>
  );
}

/** Each built-in template's mark in the dialog; a folder the reader added gets `Folder`. */
const TEMPLATE_ICONS: Record<string, LucideIcon> = { empty: File, "vite-react": Atom, "agent-starter": Bot };
function TemplateCard({ template, selected, disabled, home, onSelect }: { template: ProjectTemplate; selected: boolean; disabled: boolean; home: string | null; onSelect: () => void }) {
  const Icon = TEMPLATE_ICONS[template.id] ?? Folder;
  const unusable = Boolean(template.problem);
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      aria-label={template.name}
      aria-describedby={`start-template-${template.id}-description`}
      disabled={disabled || unusable}
      onClick={onSelect}
      title={template.problem ?? template.path}
      data-template={template.id}
      className={cn("flex w-full min-w-0 items-center gap-3 rounded-lg px-2.5 py-2 text-start outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45 disabled:cursor-not-allowed", selected ? "bg-(--control-hover)" : "hover:bg-(--control)", unusable && "opacity-60")}
    >
      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body font-medium">{template.name}</span>
        <span id={`start-template-${template.id}-description`} className={cn("block truncate text-support text-muted-foreground", !template.builtIn && !template.problem && "font-mono")}>
          {template.problem ?? (template.builtIn ? template.description : homeShort(template.description, home))}
        </span>
      </span>
      {selected && <Check aria-hidden className="size-3.5 shrink-0" />}
    </button>
  );
}

/**
 * New: a folder with its own Git repository,
 * holding the files of the template the reader picks in one first commit on
 * `main`, attached as a project like any other. It always makes a real
 * project; a session with no project at all is a different feature.
 */
function NewProjectForm() {
  const [dir, setDir] = useProjectsDir();
  const home = useHome();
  const [name, setName] = useState("");
  // Until the reader types a name, the suggestion follows the folder.
  const [edited, setEdited] = useState(false);
  const [templates, setTemplates] = useState<ProjectTemplate[] | null>(null);
  const [templatesFailure, setTemplatesFailure] = useState<StartFailure | null>(null);
  const [template, setTemplate] = useState(DEFAULT_TEMPLATE);
  const [openSession, setOpenSession] = useState(() => !setupGuideUp());
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<StartFailure | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    let live = true;
    void projectStart
      .templates()
      .then((found) => live && setTemplates(found))
      .catch((cause) => live && setTemplatesFailure(startFailure(cause)));
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (!dir || edited) return;
    let live = true;
    void projectStart.defaults(dir).then((defaults) => live && setName(defaults.suggestedName)).catch(() => {});
    return () => {
      live = false;
    };
  }, [dir, edited]);

  const trimmed = name.trim();
  const chosen = templates?.find((candidate) => candidate.id === template && !candidate.problem);
  const ready = Boolean(trimmed && dir && chosen && !busy);
  const create = async () => {
    if (!ready || !dir) return;
    setBusy(true);
    setFailure(null);
    try {
      const path = await projectStart.create(dir, trimmed, template);
      setPrefs({ projectsDir: dir });
      await attachProject(path, { openSession });
      // Closed meanwhile: the project is there, but whatever is open now is not this dialog's to close.
      if (alive.current) close();
    } catch (cause) {
      if (alive.current) setFailure(startFailure(cause));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div>
        <label htmlFor="start-quick-name" className="mb-1.5 block text-body font-medium">Project name</label>
        <input
          id="start-quick-name"
          autoFocus
          {...NO_AUTOCORRECT_INPUT_PROPS}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setEdited(true);
          }}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => event.key === "Enter" && !event.metaKey && !event.ctrlKey && void create()}
          disabled={busy}
          className={cn(PROJECT_FIELD, "font-mono")}
        />
        <div className="mt-1"><Destination label="Goes into" dir={dir} target={trimmed || null} disabled={busy} onChange={setDir} /></div>
      </div>

      <div>
        <div className="mb-1 flex items-center justify-between gap-2">
          <span id="start-quick-template-label" className="text-body font-medium">Template</span>
          <Button size="xs" variant="ghost" aria-label="Add your own templates in Settings" onClick={() => { close(); requestTemplateSettings(); }}>Add your own…</Button>
        </div>
        {templates ? (
          <div role="radiogroup" aria-labelledby="start-quick-template-label" className="-mx-1 flex max-h-52 flex-col gap-0.5 overflow-y-auto px-1 scrollbar-thin">
            {templates.map((candidate) => (
              <TemplateCard key={candidate.id} template={candidate} selected={candidate.id === template} disabled={busy} home={home} onSelect={() => setTemplate(candidate.id)} />
            ))}
          </div>
        ) : templatesFailure ? (
          <FailureNote failure={templatesFailure} />
        ) : (
          <div role="status" className="tx-late flex h-24 items-center gap-2 text-support text-muted-foreground">
            <ProcessingMark tone="current" decorative className="size-3.5" /> Loading templates…
          </div>
        )}
      </div>

      <Checkbox checked={openSession} disabled={busy} onChange={setOpenSession} label="Open a new session in it when it's ready" className="w-fit text-body text-foreground">
        Open a new session in it when it's ready
      </Checkbox>
      <p role="note" className="text-support text-muted-foreground">It starts on <span className="font-mono">main</span> with a first commit. The first time you push, TerminalX offers to make a private GitHub repository for it.</p>
      {failure && <FailureNote failure={failure} />}

      <DialogFooter>
        <Button variant="ghost" onClick={close}>Cancel</Button>
        <Button data-project-submit="" variant="accent" busy={busy} disabled={!ready} onClick={() => void create()} aria-keyshortcuts="Meta+Enter">
          Create
          <Kbd className="ms-1 bg-accent-foreground/15 text-body text-accent-foreground">{bindingText("mod+enter")}</Kbd>
        </Button>
      </DialogFooter>
    </div>
  );
}
