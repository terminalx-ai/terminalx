import { useEffect, useRef, useState, type FormEvent } from "react";
import { FolderGit2, FolderOpen, FolderPlus } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { setPrefs, usePrefs } from "@/lib/prefs";
import {
  attachProject,
  chooseProjectsDir,
  DEFAULT_TEMPLATE,
  openLocalProject,
  projectStart,
  startFailure,
  type CloneProgress,
} from "@/lib/projectStart";
import type { Project } from "@/types/session";

export type AddProjectMode = "local" | "clone" | "create";

export interface AddProjectDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialMode?: AddProjectMode;
  onAdded?: (project: Project) => void;
}

const PILL_INPUT =
  "h-9 w-full rounded-full bg-well px-3.5 text-sm text-foreground shadow-hairline outline-none placeholder:text-placeholder focus:ring-2 focus:ring-ring/40";

function newCloneId(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random()}`;
}

/**
 * Centered Onyx Add / Create Project dialog (`rounded-[24px]`).
 * Supports opening an existing local folder, cloning a Git repository, or
 * creating a fresh project folder with generous spacing, legible `text-sm`
 * labels, and pill buttons.
 */
export function AddProjectDialog({
  open,
  onOpenChange,
  initialMode = "local",
  onAdded,
}: AddProjectDialogProps) {
  const prefs = usePrefs();
  const [mode, setMode] = useState<AddProjectMode>(initialMode);
  const [localPath, setLocalPath] = useState("");
  const [repoUrl, setRepoUrl] = useState("");
  const [projectName, setProjectName] = useState("");
  const [projectsDir, setProjectsDir] = useState<string | null>(prefs.projectsDir);
  const [busy, setBusy] = useState(false);
  const [cloningId, setCloningId] = useState<string | null>(null);
  const [cloneProgress, setCloneProgress] = useState<CloneProgress | null>(null);
  const [canceledNotice, setCanceledNotice] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cloningRef = useRef<string | null>(null);
  const aliveRef = useRef(true);

  const cancelActiveClone = () => {
    const active = cloningRef.current;
    if (active) {
      void projectStart.cancelClone(active).catch(() => {});
    }
  };

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      cancelActiveClone();
    };
  }, []);

  useEffect(() => {
    if (!open) {
      cancelActiveClone();
      return;
    }
    setMode(initialMode);
    setError(null);
    setCanceledNotice(false);
    if (projectsDir) return;
    let live = true;
    void projectStart
      .defaults(null)
      .then((defaults) => {
        if (!live) return;
        setProjectsDir((current) => current ?? defaults.projectsDir);
        setProjectName((current) => current || defaults.suggestedName);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [open, initialMode, projectsDir]);

  const finish = (project: Project) => {
    onAdded?.(project);
    onOpenChange(false);
  };

  const browseLocal = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const project = await openLocalProject();
      if (project) finish(project);
    } catch (cause) {
      setError(startFailure(cause).message);
    } finally {
      setBusy(false);
    }
  };

  const chooseDir = async () => {
    const chosen = await chooseProjectsDir(projectsDir).catch(() => null);
    if (chosen) setProjectsDir(chosen);
  };

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setCanceledNotice(false);
    try {
      if (mode === "local") {
        const trimmed = localPath.trim();
        if (!trimmed) {
          setBusy(false);
          return;
        }
        const project = await attachProject(trimmed);
        finish(project);
        return;
      }
      if (!projectsDir) {
        setError("Choose a destination folder first.");
        setBusy(false);
        return;
      }
      setPrefs({ projectsDir });
      if (mode === "clone") {
        const source = repoUrl.trim();
        if (!source) {
          setBusy(false);
          return;
        }
        const id = newCloneId();
        cloningRef.current = id;
        setCloningId(id);
        setCloneProgress(null);
        const stopProgress = await projectStart.onCloneProgress?.(id, (progress) => {
          if (aliveRef.current && cloningRef.current === id) {
            setCloneProgress(progress);
          }
        }) ?? (() => {});
        try {
          const outcome = await projectStart.clone(id, source, projectsDir);
          if (!aliveRef.current || cloningRef.current !== id) return;
          const project = await attachProject(outcome.path);
          finish(project);
        } finally {
          stopProgress();
          if (cloningRef.current === id) {
            cloningRef.current = null;
          }
          if (aliveRef.current) {
            setCloningId(null);
            setCloneProgress(null);
          }
        }
        return;
      }
      const name = projectName.trim();
      if (!name) {
        setBusy(false);
        return;
      }
      const createdPath = await projectStart.create(projectsDir, name, DEFAULT_TEMPLATE);
      const project = await attachProject(createdPath);
      finish(project);
    } catch (cause) {
      if (!aliveRef.current) return;
      const failure = startFailure(cause);
      if (failure.code === "canceled") {
        setCanceledNotice(true);
      } else {
        setError(failure.message);
      }
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  const canSubmit =
    !busy &&
    (mode === "local"
      ? localPath.trim().length > 0
      : mode === "clone"
        ? repoUrl.trim().length > 0 && !!projectsDir
        : projectName.trim().length > 0 && !!projectsDir);

  const handleDialogOpenChange = (next: boolean) => {
    if (!next) {
      if (cloningRef.current) {
        cancelActiveClone();
        onOpenChange(false);
        return;
      }
      if (!busy) onOpenChange(false);
      return;
    }
    if (!busy) onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        width="max-w-[32rem]"
        overlayClassName="bg-black/55 backdrop-blur-[2px]"
        className="rounded-[24px] border border-card-edge bg-popover p-6 shadow-elevated"
        data-testid="add-project-dialog"
      >
        <DialogHeader className="mb-5 gap-1.5">
          <DialogTitle className="text-lg font-semibold tracking-tight text-foreground">
            Add project
          </DialogTitle>
          <DialogDescription className="text-sm text-muted-foreground">
            Open an existing repository, clone from Git, or create a new project workspace.
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={mode}
          onValueChange={(value) => {
            setMode(value as AddProjectMode);
            setError(null);
          }}
          className="flex flex-col gap-5"
        >
          <TabsList className="w-full justify-between p-1" aria-label="Project source">
            <TabsTrigger value="local" className="flex-1 text-xs">
              <FolderOpen className="size-3.5" aria-hidden />
              Local folder
            </TabsTrigger>
            <TabsTrigger value="clone" className="flex-1 text-xs">
              <FolderGit2 className="size-3.5" aria-hidden />
              Clone repo
            </TabsTrigger>
            <TabsTrigger value="create" className="flex-1 text-xs">
              <FolderPlus className="size-3.5" aria-hidden />
              New project
            </TabsTrigger>
          </TabsList>

          <form onSubmit={(event) => void handleSubmit(event)} className="flex flex-col gap-5">
            <TabsContent value="local" className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <label htmlFor="add-project-local-path" className="text-sm font-medium text-foreground">
                  Folder path
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="add-project-local-path"
                    type="text"
                    value={localPath}
                    onChange={(event) => setLocalPath(event.target.value)}
                    placeholder="/path/to/repository"
                    spellCheck={false}
                    className={`${PILL_INPUT} font-mono text-xs`}
                  />
                  <Button
                    type="button"
                    variant="secondary"
                    size="default"
                    disabled={busy}
                    onClick={() => void browseLocal()}
                  >
                    Browse…
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground">
                  Pick any Git repository or local folder on this machine.
                </p>
              </div>
            </TabsContent>

            <TabsContent value="clone" className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <label htmlFor="add-project-repo-url" className="text-sm font-medium text-foreground">
                  Repository URL
                </label>
                <input
                  id="add-project-repo-url"
                  type="text"
                  value={repoUrl}
                  onChange={(event) => setRepoUrl(event.target.value)}
                  placeholder="owner/repo or https://github.com/owner/repo.git"
                  spellCheck={false}
                  className={`${PILL_INPUT} font-mono text-xs`}
                />
              </div>
              <DestinationField
                dir={projectsDir}
                disabled={busy}
                onChoose={() => void chooseDir()}
              />
              {cloningId && (
                <div className="flex flex-col gap-1.5" data-testid="add-project-clone-progress">
                  <div className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
                    <ProcessingMark tone="current" decorative className="size-3.5" />
                    <span className="min-w-0 flex-1 truncate">{cloneProgress?.stage ?? "Connecting"}…</span>
                    {cloneProgress?.percent !== null && cloneProgress?.percent !== undefined && (
                      <span className="tabular-nums">{cloneProgress.percent}%</span>
                    )}
                  </div>
                  <div
                    role="progressbar"
                    aria-label="Clone progress"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={cloneProgress?.percent ?? undefined}
                    aria-valuetext={cloneProgress ? (cloneProgress.percent !== null ? `${cloneProgress.stage} ${cloneProgress.percent}%` : cloneProgress.stage) : "Connecting"}
                    className="h-1.5 w-full overflow-hidden rounded-full bg-well"
                  >
                    <div
                      className="h-full rounded-full bg-primary transition-[width] duration-150"
                      style={{ width: `${cloneProgress?.percent ?? 15}%` }}
                    />
                  </div>
                </div>
              )}
              {canceledNotice && !cloningId && (
                <div role="status" className="rounded-xl bg-well px-4 py-2.5 text-xs text-muted-foreground">
                  Clone canceled. Nothing was added.
                </div>
              )}
            </TabsContent>

            <TabsContent value="create" className="flex flex-col gap-4">
              <div className="flex flex-col gap-2">
                <label htmlFor="add-project-name" className="text-sm font-medium text-foreground">
                  Project name
                </label>
                <input
                  id="add-project-name"
                  type="text"
                  value={projectName}
                  onChange={(event) => setProjectName(event.target.value)}
                  placeholder="my-project"
                  spellCheck={false}
                  className={PILL_INPUT}
                />
              </div>
              <DestinationField
                dir={projectsDir}
                disabled={busy}
                onChoose={() => void chooseDir()}
              />
              {cloningId && (
                <div className="flex flex-col gap-1.5" data-testid="add-project-clone-progress">
                  <div className="flex items-center gap-2 text-xs text-muted-foreground" role="status">
                    <ProcessingMark tone="current" decorative className="size-3.5" />
                    <span className="min-w-0 flex-1 truncate">{cloneProgress?.stage ?? "Connecting"}…</span>
                    {cloneProgress?.percent !== null && cloneProgress?.percent !== undefined && (
                      <span className="tabular-nums">{cloneProgress.percent}%</span>
                    )}
                  </div>
                  <div
                    role="progressbar"
                    aria-label="Clone progress"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={cloneProgress?.percent ?? undefined}
                    aria-valuetext={cloneProgress ? (cloneProgress.percent !== null ? `${cloneProgress.stage} ${cloneProgress.percent}%` : cloneProgress.stage) : "Connecting"}
                    className="h-1.5 w-full overflow-hidden rounded-full bg-well"
                  >
                    <div
                      className="h-full rounded-full bg-primary transition-[width] duration-150"
                      style={{ width: `${cloneProgress?.percent ?? 15}%` }}
                    />
                  </div>
                </div>
              )}
              {canceledNotice && !cloningId && (
                <div role="status" className="rounded-xl bg-well px-4 py-2.5 text-xs text-muted-foreground">
                  Clone canceled. Nothing was added.
                </div>
              )}
            </TabsContent>

            {error && (
              <div
                role="alert"
                className="rounded-xl bg-destructive/10 px-4 py-2.5 text-sm text-destructive"
              >
                {error}
              </div>
            )}

            <DialogFooter className="mt-1 gap-2">
              {cloningId ? (
                <Button
                  type="button"
                  variant="secondary"
                  size="default"
                  onClick={cancelActiveClone}
                >
                  Cancel clone
                </Button>
              ) : (
                <>
                  <Button
                    type="button"
                    variant="ghost"
                    size="default"
                    disabled={busy}
                    onClick={() => onOpenChange(false)}
                  >
                    Cancel
                  </Button>
                  <Button type="submit" variant="default" size="default" disabled={!canSubmit}>
                    {busy && <ProcessingMark tone="current" decorative className="size-3.5" />}
                    {mode === "local"
                      ? "Add project"
                      : mode === "clone"
                        ? "Clone & open"
                        : "Create project"}
                  </Button>
                </>
              )}
            </DialogFooter>
          </form>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}

function DestinationField({
  dir,
  disabled,
  onChoose,
}: {
  dir: string | null;
  disabled: boolean;
  onChoose: () => void;
}) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm font-medium text-foreground">Parent folder</span>
      <div className="flex items-center gap-2">
        <div
          className="flex h-9 min-w-0 flex-1 items-center rounded-full bg-well px-3.5 font-mono text-xs text-muted-foreground shadow-hairline"
          title={dir ?? undefined}
          data-testid="add-project-destination"
        >
          <span className="truncate">{dir ?? "Choose a folder…"}</span>
        </div>
        <Button type="button" variant="secondary" size="default" disabled={disabled} onClick={onChoose}>
          Choose…
        </Button>
      </div>
    </div>
  );
}
