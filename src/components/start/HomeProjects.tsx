import { useEffect, useState } from "react";
import { FolderGit2 } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { useMinute } from "@/lib/statusTime";
import { errorMessage } from "@/lib/api";
import { homeShort, useHome } from "@/lib/homePath";
import { thisComputer } from "@/lib/platform";
import { openRecentProject, projectStart, recentProjects, type FoundProject } from "@/lib/projectStart";
import { useSessionStore } from "@/lib/sessions";
import { ago } from "@/lib/time";

/** Below this many projects Home also lists the repositories the agents already work in. */
export const FOUND_PROJECTS_BELOW = 5;
/** How many found repositories Home lists at most. */
export const FOUND_PROJECT_LIMIT = 5;

const FOUND_AGENTS: Record<string, string> = { claude: "Claude Code", codex: "Codex" };

const ROW = "flex h-8 w-full min-w-0 items-center gap-2.5 rounded-lg px-2.5 text-left text-body outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/40 disabled:opacity-60";

/**
 * Under the Home composer, quietly: the projects opened or worked in most lately, and, while there are only a few
 * projects, the repositories Claude Code or Codex already work in on this computer that are not projects yet. Each
 * opens on its new-session view with one click (a found one is added first). With neither, nothing is shown.
 */
export function HomeProjects({ onError }: { onError: (message: string | null) => void }) {
  useMinute();
  const store = useSessionStore();
  const home = useHome();
  const [found, setFound] = useState<FoundProject[]>([]);
  const [opening, setOpening] = useState<string | null>(null);
  const [foundError, setFoundError] = useState<string | null>(null);
  const few = store.projects.length < FOUND_PROJECTS_BELOW;
  // Asked again whenever the projects change, so one just added leaves the found list.
  const added = JSON.stringify(store.projects.map((project) => project.path));
  useEffect(() => {
    if (!few) {
      setFound([]);
      setFoundError(null);
      return;
    }
    let current = true;
    projectStart.found().then(
      (list) => { if (current) { setFound(Array.isArray(list) ? list : []); setFoundError(null); } },
      (cause) => { if (current) { setFound([]); setFoundError(errorMessage(cause)); } },
    );
    return () => { current = false; };
  }, [added, few]);

  const recent = recentProjects(store.projects, store.sessions);
  const known = new Set(store.projects.map((project) => project.path));
  const shownFound = found.filter((project) => !known.has(project.path)).slice(0, FOUND_PROJECT_LIMIT);
  const failedNote = foundError && (
    <p className="truncate px-2.5 text-support text-faint" role="status" title={foundError} data-testid="found-projects-error">
      Could not look for projects on {thisComputer}: {foundError}
    </p>
  );
  if (!recent.length && !shownFound.length) return failedNote ? <div className="mt-4 px-1 text-body" data-testid="home-projects">{failedNote}</div> : null;

  const open = async (path: string) => {
    onError(null);
    setOpening(path);
    try {
      await openRecentProject(path);
    } catch (cause) {
      onError(errorMessage(cause));
    } finally {
      setOpening(null);
    }
  };
  const icon = (path: string) => opening === path
    ? <ProcessingMark decorative className="size-3.5 shrink-0 text-muted-foreground" />
    : <FolderGit2 aria-hidden className="size-3.5 shrink-0 text-faint" />;

  return (
    <div className="-mx-2.5 mt-4 grid gap-3 text-body" data-testid="home-projects">
      {recent.length > 0 && (
        <section aria-labelledby="home-recent-projects" data-testid="recent-projects">
          <h2 id="home-recent-projects" className="px-2.5 pb-1 font-normal text-faint">Recent projects</h2>
          <ul className="grid gap-0.5">
            {recent.map(({ project, openedAt }) => (
              <li key={project.path}>
                <button type="button" disabled={opening !== null} onClick={() => void open(project.path)} aria-label={`Open ${project.name}`} title={project.path} className={ROW}>
                  {icon(project.path)}
                  <span className="shrink-0 font-medium text-foreground/90">{project.name}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-faint">{homeShort(project.path, home)}</span>
                  {openedAt > 0 && <span className="shrink-0 text-faint" data-recent-opened="">{ago(openedAt)}</span>}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {shownFound.length > 0 && (
        <section aria-labelledby="home-found-projects" data-testid="found-projects">
          <h2 id="home-found-projects" className="px-2.5 pb-1 font-normal text-faint">Found on {thisComputer}</h2>
          <ul className="grid gap-0.5">
            {shownFound.map((project) => (
              <li key={project.path}>
                <button type="button" disabled={opening !== null} onClick={() => void open(project.path)} aria-label={`Add ${project.name}`} title={project.path} className={ROW}>
                  {icon(project.path)}
                  <span className="shrink-0 font-medium text-foreground/90">{project.name}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-faint">{homeShort(project.path, home)}</span>
                  <span className="shrink-0 text-faint">{project.agents.map((agent) => FOUND_AGENTS[agent] ?? agent).join(", ")}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {failedNote}
    </div>
  );
}
