import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { setPrefs } from "@/lib/prefs";
import { announceProjectAdded } from "@/lib/projectAdded";
import { setupGuideUp } from "@/lib/quickSetup";
import { addProject, startSessionIn } from "@/lib/sessions";
import type { Project, SessionEntry } from "@/types/session";

/**
 * The three ways to a local project: a folder already on this computer, a
 * repository cloned from GitHub (or any Git URL), and a new one made from a
 * template. Each ends in the same place, a project attached and its
 * new-session view open with the composer focused (unless "Create a project"
 * was told not to open one). The start screen, the sidebar's empty state and
 * the command palette all go through here.
 */

export interface GithubRepository {
  nameWithOwner: string;
  description?: string | null;
  isPrivate: boolean;
  pushedAt?: string | null;
}

/** The reader's repositories through `gh`, or why there is no list. */
export type GithubRepositories =
  | { status: "ready"; repositories: GithubRepository[]; truncated: boolean }
  | { status: "missing" }
  | { status: "signed-out" }
  | { status: "failed"; message: string };

export interface CloneProgress {
  id: string;
  stage: string;
  percent: number | null;
}

export interface CloneOutcome {
  path: string;
  /** The repository was already cloned there; nothing was fetched. */
  existing: boolean;
}

export interface StartDefaults {
  projectsDir: string;
  suggestedName: string;
}

/** A starting point "Create a project" offers: one that ships with the app, or a folder the reader added in Settings. */
export interface ProjectTemplate {
  id: string;
  name: string;
  /** What a built-in template holds; a user template's folder. */
  description: string;
  builtIn: boolean;
  path?: string;
  /** Why a user template cannot be used now (its folder is gone). */
  problem?: string;
}

/** The built-in template a new project starts from unless the reader picks another. */
export const DEFAULT_TEMPLATE = "empty";

export type StartFailureCode =
  | "invalid-source"
  | "invalid-template"
  | "invalid-name"
  | "invalid-destination"
  | "destination-exists"
  | "access-denied"
  | "network"
  | "timed-out"
  | "disk-full"
  | "canceled"
  | "failed";

export interface StartFailure {
  code: StartFailureCode;
  message: string;
}

/** What a failed start command threw, as a code the screen can act on and a message to show. */
export function startFailure(cause: unknown): StartFailure {
  if (cause && typeof cause === "object" && "code" in cause && "message" in cause) {
    const { code, message } = cause as { code: unknown; message: unknown };
    return { code: String(code) as StartFailureCode, message: String(message) };
  }
  return { code: "failed", message: typeof cause === "string" ? cause : cause instanceof Error ? cause.message : String(cause) };
}

/**
 * A repository Claude Code or Codex has worked in that is not a project yet
 * (`found_projects.rs`): read from the folders the agents record in their own
 * config files, never from a conversation.
 */
export interface FoundProject {
  path: string;
  name: string;
  /** Which agents record it: `claude`, `codex`. */
  agents: string[];
}

export const projectStart = {
  githubRepositories: () => invoke<GithubRepositories>("github_repositories"),
  clone: (id: string, source: string, parent: string) => invoke<CloneOutcome>("project_clone", { id, source, parent }),
  cancelClone: (id: string) => invoke<void>("project_clone_cancel", { id }),
  defaults: (parent: string | null) => invoke<StartDefaults>("project_start_defaults", { parent }),
  found: async () => invoke<FoundProject[]>("projects_found"),
  create: (parent: string, name: string, template: string) => invoke<string>("project_create", { parent, name, template }),
  templates: () => invoke<ProjectTemplate[]>("project_templates"),
  addTemplate: (path: string) => invoke<ProjectTemplate>("project_template_add", { path }),
  removeTemplate: (id: string) => invoke<void>("project_template_remove", { id }),
  /** Progress of the clone started with `id`, until the returned function is called. */
  async onCloneProgress(id: string, onProgress: (progress: CloneProgress) => void): Promise<() => void> {
    try {
      return await listen<CloneProgress>("project_clone_progress", ({ payload }) => {
        if (payload.id === id) onProgress(payload);
      });
    } catch {
      // Outside a webview there is no event stream; the clone still resolves.
      return () => {};
    }
  },
};

function focusComposer() {
  setTimeout(() => document.querySelector<HTMLTextAreaElement>("textarea[data-new-session-prompt]")?.focus(), 0);
}

/**
 * Attach the folder at `path` as a project and land on its new-session view, ready to type.
 * With `openSession: false` the project is only added (and announced): whatever is open stays. So it is by itself while
 * the setup guide is up, which goes on with its next step.
 */
export async function attachProject(path: string, { openSession = !setupGuideUp() }: { openSession?: boolean } = {}): Promise<Project> {
  const project = await addProject(path);
  setPrefs({ lastProject: project.path });
  if (openSession) startSessionIn(project.path, null);
  // The guide ticks the step it was on, which says it better than a notice over it.
  if (!setupGuideUp()) announceProjectAdded(project);
  if (openSession) focusComposer();
  return project;
}

/** How many projects the start screen lists under Recent projects (PRO-130). */
export const RECENT_PROJECT_LIMIT = 5;

/** A project the start screen offers again, with when it was last opened or worked in. */
export interface RecentProject {
  project: Project;
  /** Epoch milliseconds; 0 when nothing says. */
  openedAt: number;
}

const time = (iso: string | null | undefined) => {
  const parsed = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
};

/**
 * The projects opened or worked in most lately, newest first: when a
 * project was last opened, or a session in it last changed, whichever is
 * later, as the command palette ranks them. Archived projects are left out.
 */
export function recentProjects(projects: readonly Project[], sessions: readonly Pick<SessionEntry, "projectPath" | "modified">[], limit = RECENT_PROJECT_LIMIT): RecentProject[] {
  const worked = new Map<string, number>();
  for (const session of sessions) worked.set(session.projectPath, Math.max(worked.get(session.projectPath) ?? 0, time(session.modified)));
  return projects
    .filter((project) => !project.archived)
    .map((project) => ({ project, openedAt: Math.max(time(project.lastOpened), worked.get(project.path) ?? 0) }))
    .sort((a, b) => b.openedAt - a.openedAt || a.project.name.localeCompare(b.project.name))
    .slice(0, limit);
}

/**
 * Open a recent project with one click: it is marked opened now and lands on
 * its new-session view, ready to type, as a project opened from its folder
 * does. A folder that has gone away is refused by the backend.
 */
export async function openRecentProject(path: string): Promise<Project> {
  const project = await addProject(path);
  setPrefs({ lastProject: project.path });
  startSessionIn(project.path, null);
  focusComposer();
  return project;
}

/** Ask for a folder to keep as a project template. Null when the reader backed out. */
export async function chooseTemplateFolder(): Promise<string | null> {
  const dir = await openDialog({ directory: true, multiple: false, title: "Choose a folder to start new projects from" });
  return typeof dir === "string" ? dir : null;
}

const templateSettingsListeners = new Set<() => void>();

/** Ask the app shell to open Settings → Project templates, where the reader's own templates are added. */
export function requestTemplateSettings() {
  for (const listener of [...templateSettingsListeners]) listener();
}

export function onTemplateSettingsRequest(listener: () => void): () => void {
  templateSettingsListeners.add(listener);
  return () => {
    templateSettingsListeners.delete(listener);
  };
}

/** Ask for the folder of a project. Null when the reader backed out. */
export async function chooseProjectFolder(): Promise<string | null> {
  const dir = await openDialog({ directory: true, multiple: false, title: "Open a project" });
  return typeof dir === "string" ? dir : null;
}

/** "Open local project": the folder picker, then `attachProject`. Null when the reader backed out. */
export async function openLocalProject(): Promise<Project | null> {
  const dir = await chooseProjectFolder();
  return dir ? attachProject(dir) : null;
}

/** Ask for a folder to put a project in, starting from `current`. Null when the reader backed out. */
export async function chooseProjectsDir(current: string | null): Promise<string | null> {
  const dir = await openDialog({ directory: true, multiple: false, title: "Choose where to put the project", defaultPath: current ?? undefined, canCreateDirectories: true });
  return typeof dir === "string" ? dir : null;
}

/** The ways into the "Add a project" dialog: a folder that is here, a repository to clone, a new project. */
export type ProjectStartDialog = "local" | "github" | "quick";

let dialog: ProjectStartDialog | null = null;
const listeners = new Set<() => void>();
const __subscribe_listeners = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

/** Open "Add a project" on one of its ways in, or close it. */
export function openProjectStart(next: ProjectStartDialog | null) {
  dialog = next;
  for (const listener of [...listeners]) listener();
}

/** Whether that dialog is open. */
export function projectStartDialogOpen(): boolean {
  return dialog !== null;
}

export function useProjectStartDialog(): ProjectStartDialog | null {
  return useSyncExternalStore(
    __subscribe_listeners,
    () => dialog,
    () => null,
  );
}

export interface StartAction {
  id: ProjectStartDialog;
  label: string;
  hint: string;
  run: () => void | Promise<unknown>;
}

/** The three actions, in the order every surface lists them. */
export const START_ACTIONS: StartAction[] = [
  { id: "local", label: "Open local project", hint: "Choose a folder on this computer", run: openLocalProject },
  { id: "github", label: "Open GitHub project", hint: "Clone one of your repositories, or any Git URL", run: () => openProjectStart("github") },
  { id: "quick", label: "Quick start", hint: "Create a new empty project to try things in", run: () => openProjectStart("quick") },
];
