import { goesOnByItself, tabTurnFailed } from "@terminalx/portable/goesOn";
import { basename } from "@/lib/paths";
import type { HarnessInfo, Project, SessionEntry, TabStatus, Workspace } from "@/types/session";
import { workspaceName } from "@terminalx/portable/dashboard";
import { tabLabel } from "@/lib/tabFront";

export type PaletteEntityGroup = "sessions" | "session-tabs" | "workspaces" | "projects";

export interface SearchField {
  text: string;
  normalized: string;
  target: "primary" | "secondary" | "keywords";
  weight: number;
}

export interface PaletteEntityBase {
  id: string;
  group: string;
  primary: string;
  secondary: string;
  recentAt: number;
  searchFields: SearchField[];
}

export interface PaletteSessionItem extends PaletteEntityBase {
  group: "sessions";
  sessionId: string;
  projectPath: string;
  branch: string | null;
  agents: string[];
  agentIds: string[];
  modified: string;
  /** A cloud session's key (`cloud:<orgId>:<workspaceId>:<sessionId>`); opening it selects it and never wakes it. */
  cloudKey?: string;
  /** A session on a paired machine (`machine:<machineId>:<projectId>:<sessionId>`). Like a cloud one, it is not in the local store. */
  machineKey?: string;
  /** Archived (#718): found by what is typed, never among the recent ones, and said so on its row. */
  archived?: boolean;
}

export interface PaletteSessionTabItem extends PaletteEntityBase {
  group: "session-tabs";
  sessionId: string;
  tabId: string;
  sessionTitle: string;
  tabTitle: string;
  harness: string;
  harnessName: string;
  model?: string;
  status: TabStatus;
  /** Its last turn failed and nobody has looked since. */
  turnFailed?: boolean;
  modified: string;
  projectPath: string;
  /** Cloud session key when this tab belongs to a cloud session. */
  cloudKey?: string;
  /** Machine session key when this tab belongs to a session on a paired machine. */
  machineKey?: string;
  archived?: boolean;
  /** Pre-normalized own-identity fields (`tabTitle`, `harnessName`, `model`) so keystroke filtering avoids repeated NFKD work. */
  ownNormalized?: readonly string[];
}

export interface PaletteWorkspaceItem extends PaletteEntityBase {
  group: "workspaces";
  projectPath: string;
  workspace: Workspace;
  projectName: string;
}

export interface PaletteProjectItem extends PaletteEntityBase {
  group: "projects";
  /** A local project; absent for a cloud one. */
  project?: Project;
  /** A cloud project's key (`cloud:<orgId>:<identity>`); opening it focuses it and never wakes anything. */
  cloudKey?: string;
  /** A specific numbered cloud workspace's key (`cloud:<orgId>:<workspaceId>`). */
  cloudWorkspaceKey?: string;
}

export type PaletteEntityItem = PaletteSessionItem | PaletteSessionTabItem | PaletteWorkspaceItem | PaletteProjectItem;

export interface PaletteIndex {
  sessions: PaletteSessionItem[];
  /** Tabs inside sessions (PRO-197): optional for callers constructing minimal indices in tests. */
  tabs?: PaletteSessionTabItem[];
  workspaces: PaletteWorkspaceItem[];
  projects: PaletteProjectItem[];
}

export interface MatchRange {
  start: number;
  end: number;
}

export interface PaletteMatch<T extends PaletteEntityBase = PaletteEntityItem> {
  item: T;
  score: number;
  primaryRanges: MatchRange[];
  secondaryRanges: MatchRange[];
}

export interface PaletteSearchGroups {
  sessions: PaletteMatch<PaletteSessionItem>[];
  tabs: PaletteMatch<PaletteSessionTabItem>[];
  workspaces: PaletteMatch<PaletteWorkspaceItem>[];
  projects: PaletteMatch<PaletteProjectItem>[];
}

export type SmartInput =
  | {
      kind: "github";
      type: "issue" | "pull";
      number: number;
      owner: string | null;
      repo: string | null;
      url: string | null;
    }
  | { kind: "path"; path: string };

const EMPTY_INDEX: PaletteIndex = { sessions: [], tabs: [], workspaces: [], projects: [] };

function normalize(value: string): string {
  return value.toLocaleLowerCase().normalize("NFKD");
}

function cleanPath(path: string): string {
  return path === "/" ? path : path.replace(/\/+$/, "");
}

function parseDate(value?: string | null): number {
  const timestamp = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function searchFields(primary: string, secondary: string, keywords: string[]): SearchField[] {
  return [
    { text: primary, normalized: normalize(primary), target: "primary", weight: 0 },
    { text: secondary, normalized: normalize(secondary), target: "secondary", weight: 18 },
    ...keywords.filter(Boolean).map((text) => ({ text, normalized: normalize(text), target: "keywords" as const, weight: 36 })),
  ];
}

/** Index a small dynamic row (a file or command) with the same matcher as store entities. */
export function indexPaletteItem<T extends Omit<PaletteEntityBase, "searchFields">>(item: T, keywords: string[] = []): T & PaletteEntityBase {
  return { ...item, searchFields: searchFields(item.primary, item.secondary, keywords) };
}

/** Build normalized palette documents when the shared store changes, never per keystroke. */
export function buildPaletteIndex(
  sessions: SessionEntry[],
  projects: Project[],
  workspaces: Record<string, Workspace[]>,
  harnesses: HarnessInfo[],
): PaletteIndex {
  if (!sessions.length && !projects.length) return EMPTY_INDEX;

  const projectByPath = new Map(projects.map((project) => [project.path, project]));
  const harnessById = new Map(harnesses.map((harness) => [harness.id, harness.name]));
  const workspaceByPath = new Map<string, Workspace>();
  for (const list of Object.values(workspaces)) {
    for (const workspace of list) workspaceByPath.set(cleanPath(workspace.path), workspace);
  }

  // Archived sessions are indexed too (#718), so one can be found by its title; `searchPaletteIndex` keeps them out of the recent list.
  const indexedSessions = sessions
    .map((session): PaletteSessionItem => {
      const project = projectByPath.get(session.projectPath);
      // A quick chat has no project; its path ends in its own id, which names nothing.
      const quick = session.kind === "quick";
      const projectName = quick ? "Quick chat" : (project?.name ?? basename(session.projectPath));
      const removedWorkspace = session.worktreeRemoved ? session.removedWorkspace : null;
      const workspace = session.worktreeRemoved ? undefined : workspaceByPath.get(cleanPath(session.cwd));
      const branch = session.worktreeRemoved ? (removedWorkspace?.branch ?? null) : (session.branch ?? workspace?.branch ?? null);
      const agents = [
        ...new Set(
          session.tabs.map((tab) => harnessById.get(tab.harness) ?? tab.harness),
        ),
      ];
      const agentIds = [...new Set(session.tabs.map((tab) => tab.harness))];
      const agentLabel = agents.length ? agents.join(", ") : "Workspace";
      const location = session.worktreeRemoved
        ? workspaceName(session)
        : quick && cleanPath(session.cwd) === cleanPath(session.projectPath)
          ? "Scratch folder"
          : (branch ?? workspace?.name ?? basename(session.cwd));
      const secondary = `${projectName} · ${location}${session.worktreeRemoved ? " (removed)" : ""} · ${agentLabel}${session.archived ? " · Archived" : ""}`;
      return {
        id: `session:${session.id}`,
        group: "sessions",
        sessionId: session.id,
        projectPath: session.projectPath,
        branch,
        agents,
        agentIds,
        modified: session.modified,
        primary: session.title,
        secondary,
        recentAt: parseDate(session.modified),
        ...(session.archived ? { archived: true } : {}),
        searchFields: searchFields(session.title, secondary, [session.cwd, removedWorkspace?.path ?? "", removedWorkspace?.branch ?? "", session.issue?.identifier ?? "", session.issue?.title ?? ""]),
      };
    });

  // Tabs inside sessions (PRO-197): indexed so searching a tab title opens that tab directly.
  const indexedTabs: PaletteSessionTabItem[] = [];
  for (const session of sessions) {
    const project = projectByPath.get(session.projectPath);
    const quick = session.kind === "quick";
    const projectName = quick ? "Quick chat" : (project?.name ?? basename(session.projectPath));
    const removedWorkspace = session.worktreeRemoved ? session.removedWorkspace : null;
    const workspace = session.worktreeRemoved ? undefined : workspaceByPath.get(cleanPath(session.cwd));
    const branch = session.worktreeRemoved ? (removedWorkspace?.branch ?? null) : (session.branch ?? workspace?.branch ?? null);
    for (const tab of session.tabs) {
      const harnessName = harnessById.get(tab.harness) ?? tab.harness;
      const resolvedTitle = tabLabel(tab, (id) => harnessById.get(id) ?? id);
      const primary = `${session.title} › ${resolvedTitle}`;
      const detailParts = [harnessName, tab.model || null, projectName].filter(Boolean);
      const secondary = `${detailParts.join(" · ")}${session.archived ? " · Archived" : ""}`;
      indexedTabs.push({
        id: `session-tab:${session.id}:${tab.id}`,
        group: "session-tabs",
        sessionId: session.id,
        tabId: tab.id,
        sessionTitle: session.title,
        tabTitle: resolvedTitle,
        harness: tab.harness,
        harnessName,
        ...(tab.model ? { model: tab.model } : {}),
        status: goesOnByItself(tab) ? "in_progress" : tabTurnFailed(tab) ? "completed" : tab.status,
        ...(tabTurnFailed(tab) ? { turnFailed: true } : {}),
        modified: tab.modified || session.modified,
        projectPath: session.projectPath,
        primary,
        secondary,
        recentAt: parseDate(tab.modified || session.modified),
        ...(session.archived ? { archived: true } : {}),
        ownNormalized: [resolvedTitle, harnessName, tab.model ?? ""].filter(Boolean).map(normalize),
        searchFields: [
          // Give the tab's own title top weight so searching a tab title directly ranks first.
          { text: resolvedTitle, normalized: normalize(resolvedTitle), target: "keywords", weight: -8 },
          ...searchFields(primary, secondary, [session.title, harnessName, tab.model ?? "", projectName, branch ?? "", tab.status]),
        ],
      });
    }
  }

  const lastSessionByPath = new Map<string, number>();
  const lastSessionByProject = new Map<string, number>();
  for (const session of sessions) {
    const modified = parseDate(session.modified);
    const cwd = cleanPath(session.cwd);
    lastSessionByPath.set(cwd, Math.max(lastSessionByPath.get(cwd) ?? 0, modified));
    lastSessionByProject.set(session.projectPath, Math.max(lastSessionByProject.get(session.projectPath) ?? 0, modified));
  }

  const indexedWorkspaces: PaletteWorkspaceItem[] = [];
  for (const project of projects) {
    if (project.archived) continue;
    for (const workspace of workspaces[project.path] ?? []) {
      const primary = workspace.branch ?? workspace.name;
      const secondary = [project.name, [workspace.ahead ? `↑${workspace.ahead}` : "", workspace.behind ? `↓${workspace.behind}` : ""].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
      indexedWorkspaces.push({
        id: `workspace:${workspace.path}`,
        group: "workspaces",
        projectPath: project.path,
        workspace,
        projectName: project.name,
        primary,
        secondary,
        recentAt: lastSessionByPath.get(cleanPath(workspace.path)) ?? parseDate(project.lastOpened),
        searchFields: searchFields(primary, secondary, [workspace.name, workspace.path, project.path]),
      });
    }
  }

  const indexedProjects = projects
    .filter((project) => !project.archived)
    .map((project): PaletteProjectItem => ({
      id: `project:${project.path}`,
      group: "projects",
      project,
      primary: project.name,
      secondary: project.path,
      recentAt: Math.max(parseDate(project.lastOpened), lastSessionByProject.get(project.path) ?? 0),
      searchFields: searchFields(project.name, project.path, []),
    }));

  const recent = <T extends PaletteEntityBase>(items: T[]): T[] =>
    items.sort((a, b) => b.recentAt - a.recentAt || a.primary.localeCompare(b.primary));

  return {
    sessions: recent(indexedSessions),
    tabs: recent(indexedTabs),
    workspaces: recent(indexedWorkspaces),
    projects: recent(indexedProjects),
  };
}

/** What the palette needs of a cloud session (PRO-23 CS-19); `CloudDashboardSession` has it. */
export interface CloudPaletteSession {
  key: string;
  title: string;
  projectKey: string;
  projectName: string;
  /** `host/owner/name`; null for a blank project. */
  repository: string | null;
  orgName: string;
  workspaceName: string;
  branch?: string | null;
  worktreeName?: string | null;
  modified: string;
  archived: boolean;
  tabs: { tabId?: string; title?: string | null; harness: string; status?: TabStatus }[];
}

/** Cloud sessions as palette documents: found by title, project or repository, branch, workspace and organization. */
export function buildCloudPaletteSessions(sessions: readonly CloudPaletteSession[], harnesses: HarnessInfo[]): PaletteSessionItem[] {
  const harnessById = new Map(harnesses.map((harness) => [harness.id, harness.name]));
  return sessions
    .filter((session) => !session.archived)
    .map((session): PaletteSessionItem => {
      const agentIds = [...new Set(session.tabs.map((tab) => tab.harness))];
      const agents = agentIds.map((id) => harnessById.get(id) ?? id);
      const branch = session.branch ?? null;
      const location = branch ?? session.worktreeName ?? session.workspaceName;
      const secondary = `${session.projectName} · ${location} · ${session.orgName} cloud · ${agents.length ? agents.join(", ") : "Workspace"}`;
      return {
        id: `cloud-session:${session.key}`,
        group: "sessions",
        sessionId: session.key,
        cloudKey: session.key,
        projectPath: session.projectKey,
        branch,
        agents,
        agentIds,
        modified: session.modified,
        primary: session.title,
        secondary,
        recentAt: parseDate(session.modified),
        searchFields: searchFields(session.title, secondary, [session.repository ?? "", session.workspaceName, session.worktreeName ?? "", branch ?? "", session.orgName]),
      };
    });
}

/** Cloud session tabs as palette documents (PRO-197): found by tab title, agent or session title. */
export function buildCloudPaletteSessionTabs(sessions: readonly CloudPaletteSession[], harnesses: HarnessInfo[]): PaletteSessionTabItem[] {
  const harnessById = new Map(harnesses.map((harness) => [harness.id, harness.name]));
  const out: PaletteSessionTabItem[] = [];
  for (const session of sessions) {
    if (session.archived) continue;
    for (const tab of session.tabs) {
      if (!tab.tabId) continue;
      const harnessName = harnessById.get(tab.harness) ?? tab.harness;
      const resolvedTitle = tab.title?.trim() || harnessName;
      const primary = `${session.title} › ${resolvedTitle}`;
      const secondary = `${harnessName} · ${session.projectName} · ${session.orgName} cloud`;
      out.push({
        id: `cloud-session-tab:${session.key}:${tab.tabId}`,
        group: "session-tabs",
        sessionId: session.key,
        tabId: tab.tabId,
        cloudKey: session.key,
        sessionTitle: session.title,
        tabTitle: resolvedTitle,
        harness: tab.harness,
        harnessName,
        status: tab.status ?? "idle",
        modified: session.modified,
        projectPath: session.projectKey,
        primary,
        secondary,
        recentAt: parseDate(session.modified),
        ownNormalized: [resolvedTitle, harnessName].filter(Boolean).map(normalize),
        searchFields: [
          { text: resolvedTitle, normalized: normalize(resolvedTitle), target: "keywords", weight: -8 },
          ...searchFields(primary, secondary, [session.title, harnessName, session.orgName, session.workspaceName, session.branch ?? ""]),
        ],
      });
    }
  }
  return out;
}

/** What the palette needs of a session on a paired machine; `MachineDashboardSession` has it. */
export interface MachinePaletteSession {
  key: string;
  title: string;
  projectKey: string;
  projectName: string;
  machineName: string;
  branch?: string | null;
  worktreeName?: string | null;
  modified: string;
  archived: boolean;
  tabs: { tabId: string; title?: string | null; harness: string; status?: TabStatus }[];
}

/** Sessions on paired machines as palette documents: found by title, project, branch and machine. */
export function buildMachinePaletteSessions(sessions: readonly MachinePaletteSession[], harnesses: HarnessInfo[]): PaletteSessionItem[] {
  const harnessById = new Map(harnesses.map((harness) => [harness.id, harness.name]));
  return sessions
    .filter((session) => !session.archived)
    .map((session): PaletteSessionItem => {
      const agentIds = [...new Set(session.tabs.map((tab) => tab.harness))];
      const agents = agentIds.map((id) => harnessById.get(id) ?? id);
      const branch = session.branch ?? null;
      const secondary = [session.projectName, branch ?? session.worktreeName, session.machineName, agents.join(", ")].filter(Boolean).join(" · ");
      return {
        id: `machine-session:${session.key}`,
        group: "sessions",
        sessionId: session.key,
        machineKey: session.key,
        projectPath: session.projectKey,
        branch,
        agents,
        agentIds,
        modified: session.modified,
        primary: session.title,
        secondary,
        recentAt: parseDate(session.modified),
        searchFields: searchFields(session.title, secondary, [session.machineName, session.worktreeName ?? "", branch ?? ""]),
      };
    });
}

/** Their tabs, as `buildCloudPaletteSessionTabs` has the cloud's. */
export function buildMachinePaletteSessionTabs(sessions: readonly MachinePaletteSession[], harnesses: HarnessInfo[]): PaletteSessionTabItem[] {
  const harnessById = new Map(harnesses.map((harness) => [harness.id, harness.name]));
  return sessions.filter((session) => !session.archived).flatMap((session) => session.tabs.map((tab): PaletteSessionTabItem => {
    const harnessName = harnessById.get(tab.harness) ?? tab.harness;
    const tabTitle = tab.title?.trim() || harnessName;
    const primary = `${session.title} › ${tabTitle}`;
    const secondary = `${harnessName} · ${session.projectName} · ${session.machineName}`;
    return {
      id: `machine-session-tab:${session.key}:${tab.tabId}`,
      group: "session-tabs",
      sessionId: session.key,
      tabId: tab.tabId,
      machineKey: session.key,
      sessionTitle: session.title,
      tabTitle,
      harness: tab.harness,
      harnessName,
      status: tab.status ?? "idle",
      modified: session.modified,
      projectPath: session.projectKey,
      primary,
      secondary,
      recentAt: parseDate(session.modified),
      ownNormalized: [tabTitle, harnessName].filter(Boolean).map(normalize),
      searchFields: [
        { text: tabTitle, normalized: normalize(tabTitle), target: "keywords", weight: -8 },
        ...searchFields(primary, secondary, [session.title, harnessName, session.machineName, session.branch ?? ""]),
      ],
    };
  }));
}

/** The index with sessions kept elsewhere, in the cloud or on a paired machine, and their tabs among the sessions, newest first; the same index when there are none. */
export function withCloudSessions(index: PaletteIndex, cloud: PaletteSessionItem[], cloudTabs: PaletteSessionTabItem[] = []): PaletteIndex {
  if (!cloud.length && !cloudTabs.length) return index;
  return {
    ...index,
    sessions: [...index.sessions, ...cloud].sort((a, b) => b.recentAt - a.recentAt || a.primary.localeCompare(b.primary)),
    tabs: [...(index.tabs ?? []), ...cloudTabs].sort((a, b) => b.recentAt - a.recentAt || a.primary.localeCompare(b.primary)),
  };
}

/** What the palette needs of a cloud project: the sidebar's own placement, and its organization's section name. */
export interface CloudPaletteProject {
  key: string;
  fullName: string;
  /** `host/owner/name`, or `blank/<name>` for a project with no repository. */
  identity: string;
  blank: boolean;
  orgName: string;
  workspaces: { name: string; lastActivity: number; key?: string; number?: number; ownerName?: string | null }[];
}

/**
 * Cloud projects as palette documents, each labelled with its organization so
 * two projects of the same name in two organizations read apart. Found by
 * name, repository, organization and workspace name, plus numbered workspaces
 * indexed directly by `#<number>` and owner.
 */
export function buildCloudPaletteProjects(projects: readonly CloudPaletteProject[]): PaletteProjectItem[] {
  const entries = projects.map((project): PaletteProjectItem => {
    const where = project.blank ? "no repository" : project.identity;
    const secondary = `${project.orgName} cloud · ${where}`;
    return {
      id: `cloud-project:${project.key}`,
      group: "projects",
      cloudKey: project.key,
      primary: project.fullName,
      secondary,
      recentAt: Math.max(0, ...project.workspaces.map((workspace) => workspace.lastActivity)),
      searchFields: searchFields(project.fullName, secondary, [project.orgName, ...project.workspaces.map((workspace) => workspace.name)]),
    };
  });
  const seen = new Set<string>();
  for (const project of projects) {
    for (const workspace of project.workspaces) {
      if (!workspace.number || !workspace.key || seen.has(workspace.key)) continue;
      seen.add(workspace.key);
      const primary = `#${workspace.number} · ${workspace.name}`;
      const secondary = [project.orgName, workspace.ownerName, project.fullName].filter(Boolean).join(" · ");
      entries.push({
        id: `cloud-workspace:${workspace.key}`,
        group: "projects",
        cloudWorkspaceKey: workspace.key,
        primary,
        secondary,
        recentAt: workspace.lastActivity,
        searchFields: searchFields(primary, secondary, [project.orgName, `#${workspace.number}`, String(workspace.number), workspace.ownerName ?? ""]),
      });
    }
  }
  return entries;
}

/**
 * The index with cloud projects among the projects. Beside them, a local
 * project says it is local, so the list never leaves "which one is this?"
 * open. The same index when there are none (signed out, no cloud).
 */
export function withCloudProjects(index: PaletteIndex, cloud: PaletteProjectItem[]): PaletteIndex {
  if (!cloud.length) return index;
  const local = index.projects.map((item) => {
    const secondary = `Local · ${item.secondary}`;
    return { ...item, secondary, searchFields: searchFields(item.primary, secondary, ["this computer"]) };
  });
  return {
    ...index,
    projects: [...local, ...cloud].sort((a, b) => b.recentAt - a.recentAt || a.primary.localeCompare(b.primary)),
  };
}

interface TextMatch {
  score: number;
  ranges: MatchRange[];
}

function fuzzyText(normalized: string, token: string): TextMatch | null {
  const exact = normalized.indexOf(token);
  if (exact >= 0) {
    const boundary = exact === 0 || /[\s/_.-]/.test(normalized[exact - 1] ?? "");
    return {
      score: exact * 2 - (exact === 0 ? 90 : boundary ? 48 : 0) - token.length * 3,
      ranges: [{ start: exact, end: exact + token.length }],
    };
  }

  const positions: number[] = [];
  let cursor = 0;
  let gaps = 0;
  for (let i = 0; i < token.length; i++) {
    const at = normalized.indexOf(token[i], cursor);
    if (at < 0) return null;
    if (i > 0) gaps += at - cursor;
    positions.push(at);
    cursor = at + 1;
  }
  const ranges: MatchRange[] = new Array(positions.length);
  for (let i = 0; i < positions.length; i++) {
    ranges[i] = { start: positions[i], end: positions[i] + 1 };
  }
  return { score: 100 + positions[0] * 2 + gaps * 5 - token.length, ranges };
}

function mergeRanges(ranges: MatchRange[]): MatchRange[] {
  if (ranges.length < 2) return ranges;
  const sorted = [...ranges].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: MatchRange[] = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i++) {
    const range = sorted[i];
    const last = merged[merged.length - 1];
    if (range.start <= last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
}

/** Where `token` stands, letter for letter, in the row's own title or second line. */
function exactIn(item: PaletteEntityBase, target: SearchField["target"], token: string): MatchRange[] {
  const fields = item.searchFields;
  for (let i = 0; i < fields.length; i++) {
    if (fields[i].target === target) {
      const at = fields[i].normalized.indexOf(token);
      return at < 0 ? [] : [{ start: at, end: at + token.length }];
    }
  }
  return [];
}

function tokenizeQuery(query: string): string[] {
  const trimmed = normalize(query).trim();
  return trimmed ? trimmed.split(/\s+/) : [];
}

function matchItemTokens<T extends PaletteEntityBase>(item: T, tokens: readonly string[]): PaletteMatch<T> | null {
  if (!tokens.length) return { item, score: 0, primaryRanges: [], secondaryRanges: [] };

  let score = 0;
  const primaryRanges: MatchRange[] = [];
  const secondaryRanges: MatchRange[] = [];
  const fields = item.searchFields;
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t];
    let bestField: SearchField | null = null;
    let bestMatch: TextMatch | null = null;
    let bestScore = Infinity;
    for (let f = 0; f < fields.length; f++) {
      const field = fields[f];
      const match = fuzzyText(field.normalized, token);
      if (!match) continue;
      const candidateScore = match.score + field.weight;
      if (candidateScore < bestScore) {
        bestField = field;
        bestMatch = match;
        bestScore = candidateScore;
      }
    }
    if (!bestField || !bestMatch) return null;
    score += bestScore;
    if (bestField.target === "primary") primaryRanges.push(...bestMatch.ranges);
    if (bestField.target === "secondary") secondaryRanges.push(...bestMatch.ranges);
    // A field nobody sees, or the second line, matched better: the word is still marked where the row shows it.
    if (bestField.target !== "primary") primaryRanges.push(...exactIn(item, "primary", token));
    if (bestField.target === "keywords") secondaryRanges.push(...exactIn(item, "secondary", token));
  }
  return { item, score, primaryRanges: mergeRanges(primaryRanges), secondaryRanges: mergeRanges(secondaryRanges) };
}

function compareMatches<T extends PaletteEntityBase>(a: PaletteMatch<T>, b: PaletteMatch<T>): number {
  return a.score - b.score || b.item.recentAt - a.item.recentAt || a.item.primary.localeCompare(b.item.primary);
}

function rankPaletteItemsWithTokens<T extends PaletteEntityBase>(items: readonly T[], tokens: readonly string[]): PaletteMatch<T>[] {
  const matches: PaletteMatch<T>[] = [];
  for (let i = 0; i < items.length; i++) {
    const match = matchItemTokens(items[i], tokens);
    if (match) matches.push(match);
  }
  if (!tokens.length) return matches;
  return matches.sort(compareMatches);
}

export function rankPaletteItems<T extends PaletteEntityBase>(items: T[], query: string): PaletteMatch<T>[] {
  const tokens = tokenizeQuery(query);
  return rankPaletteItemsWithTokens(items, tokens);
}

/** How far an archived session sits behind a live one that matches as well (#718). */
const ARCHIVED_PENALTY = 24;

function matchesOwnTabIdentityTokens(tab: PaletteSessionTabItem, tokens: readonly string[]): boolean {
  if (!tokens.length) return true;
  const ownFields = tab.ownNormalized ?? [tab.tabTitle, tab.harnessName, tab.model ?? ""].filter(Boolean).map(normalize);
  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t];
    for (let f = 0; f < ownFields.length; f++) {
      if (fuzzyText(ownFields[f], token) !== null) return true;
    }
  }
  return false;
}

export function searchPaletteIndex(index: PaletteIndex, query: string): PaletteSearchGroups {
  // With nothing typed the list is the recent sessions, and an archived one is not among them; typed for, it is found.
  const tokens = tokenizeQuery(query);
  const allTabs = index.tabs ?? [];
  if (!tokens.length) {
    const sessions: PaletteMatch<PaletteSessionItem>[] = [];
    for (let i = 0; i < index.sessions.length; i++) {
      const item = index.sessions[i];
      if (!item.archived) sessions.push({ item, score: 0, primaryRanges: [], secondaryRanges: [] });
    }
    const tabs: PaletteMatch<PaletteSessionTabItem>[] = [];
    for (let i = 0; i < allTabs.length; i++) {
      const item = allTabs[i];
      if (!item.archived) tabs.push({ item, score: 0, primaryRanges: [], secondaryRanges: [] });
    }
    return {
      sessions,
      tabs,
      workspaces: rankPaletteItemsWithTokens(index.workspaces, tokens),
      projects: rankPaletteItemsWithTokens(index.projects, tokens),
    };
  }

  const sessions: PaletteMatch<PaletteSessionItem>[] = [];
  for (let i = 0; i < index.sessions.length; i++) {
    const match = matchItemTokens(index.sessions[i], tokens);
    if (!match) continue;
    if (match.item.archived) match.score += ARCHIVED_PENALTY;
    sessions.push(match);
  }
  sessions.sort(compareMatches);

  const tabs: PaletteMatch<PaletteSessionTabItem>[] = [];
  for (let i = 0; i < allTabs.length; i++) {
    const item = allTabs[i];
    const match = matchItemTokens(item, tokens);
    if (!match) continue;
    // Require at least one token to match the tab's own title, agent or model so searching a session title or branch never duplicates every child tab.
    if (!matchesOwnTabIdentityTokens(item, tokens)) continue;
    if (item.archived) match.score += ARCHIVED_PENALTY;
    tabs.push(match);
  }
  tabs.sort(compareMatches);

  return {
    sessions,
    tabs,
    workspaces: rankPaletteItemsWithTokens(index.workspaces, tokens),
    projects: rankPaletteItemsWithTokens(index.projects, tokens),
  };
}

/** Recognise decisive inputs before ordinary fuzzy search. */
export function parseSmartInput(raw: string): SmartInput | null {
  const value = raw.trim();
  const github = /^https?:\/\/(?:www\.)?github\.com\/([^/?#]+)\/([^/?#]+)\/(issues|pull)\/(\d+)(?:[/?#].*)?$/i.exec(value);
  if (github) {
    return {
      kind: "github",
      type: github[3].toLowerCase() === "pull" ? "pull" : "issue",
      number: Number(github[4]),
      owner: github[1],
      repo: github[2].replace(/\.git$/i, ""),
      url: `https://github.com/${github[1]}/${github[2].replace(/\.git$/i, "")}/${github[3]}/${github[4]}`,
    };
  }
  const number = /^#(\d+)$/.exec(value);
  if (number) return { kind: "github", type: "issue", number: Number(number[1]), owner: null, repo: null, url: null };

  if (/^file:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      if (url.protocol === "file:") return { kind: "path", path: cleanPath(decodeURIComponent(url.pathname)) };
    } catch {
      return null;
    }
  }
  if (value.startsWith("/") && value.length > 1) return { kind: "path", path: cleanPath(value) };
  return null;
}

/**
 * What the palette is narrowed to. Each tab of the strip (design 07.05) is a
 * scope; "cloud" ("Go to cloud session…") is narrower than any tab and is
 * shown under Sessions.
 */
export type PaletteScope = "all" | "sessions" | "projects" | "actions" | "settings" | "cloud" | "organizations";

/** The tab strip, in its order on screen. */
export const PALETTE_TABS = [
  { id: "all", label: "All" },
  { id: "sessions", label: "Sessions" },
  { id: "projects", label: "Projects" },
  { id: "actions", label: "Actions" },
  { id: "settings", label: "Settings" },
] as const satisfies readonly { id: PaletteScope; label: string }[];

export const ORGANIZATIONS_TAB = { id: "organizations", label: "Organizations" } as const;
export type PaletteTab = (typeof PALETTE_TABS)[number]["id"] | typeof ORGANIZATIONS_TAB.id;
type PaletteTabItem = { id: PaletteTab; label: string };

/** The tab a scope is shown under: the cloud sessions are among the Sessions. */
export function paletteTabOf(scope: PaletteScope): PaletteTab {
  return scope === "cloud" ? "sessions" : scope;
}

/**
 * The result groups a narrowed scope keeps; "all" keeps every group. A
 * workspace is a project's branch, so it is listed under Projects. Actions are
 * the open session's ("session-actions") and the app's ("commands"). Files and
 * smart input (an issue, a pull request, a path) are only searched in All.
 * Settings is its rows when typed for; with nothing typed, its pages and each
 * project's own settings.
 */
export const PALETTE_SCOPE_GROUPS: Record<Exclude<PaletteScope, "all">, readonly string[]> = {
  sessions: ["sessions"],
  cloud: ["sessions"],
  projects: ["projects", "workspaces"],
  actions: ["session-actions", "commands"],
  settings: ["settings", "settings-pages", "settings-projects"],
  organizations: ["organizations", "organization-actions", "sessions"],
};

/** Whether a scope shows a result group. */
export function paletteScopeShows(scope: PaletteScope, group: string): boolean {
  return scope === "all" || PALETTE_SCOPE_GROUPS[scope].includes(group);
}

/** The search field's placeholder for a scope. */
export function palettePlaceholder(scope: PaletteScope): string {
  switch (scope) {
    case "settings": return "Search settings…";
    case "organizations": return "Search organizations…";
    case "cloud": return "Search cloud sessions…";
    case "sessions": return "Search sessions…";
    case "projects": return "Search projects and workspaces…";
    case "actions": return "Search actions…";
    case "all": return "Search sessions, workspaces, projects, files, settings and commands…";
  }
}

/** The tab Tab moves to from `tab` (Shift+Tab goes the other way), round the strip. */
export function stepPaletteTab(tab: PaletteTab, by: 1 | -1, tabs: readonly PaletteTabItem[] = PALETTE_TABS): PaletteTab {
  const at = tabs.findIndex((item) => item.id === tab);
  return tabs[(at + by + tabs.length) % tabs.length].id;
}

export function organizationSwitchQuery(query: string): string | null {
  const match = /^switch(?:\s+(.*))?$/i.exec(query.trim());
  return match ? match[1] ?? "" : null;
}

/**
 * Items in the order `first` names them by id, then the rest as they were. The
 * Actions list with nothing typed is in this order (design 07.04: the most
 * used first), and it breaks ties between equal matches when searched.
 */
export function orderPaletteItems<T extends { id: string; recentAt: number }>(items: T[], first: readonly string[]): T[] {
  const rank = new Map(first.map((id, index) => [id, index]));
  const ordered = items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (rank.get(a.item.id) ?? first.length) - (rank.get(b.item.id) ?? first.length) || a.index - b.index);
  return ordered.map(({ item }, index) => ({ ...item, recentAt: ordered.length - index }));
}

/** What the palette needs of a sidebar section to offer it as a destination. */
export interface PaletteSection {
  id: string;
  name: string;
  emoji?: string | null;
  sessions: string[];
}

export interface SectionChoice {
  section: PaletteSection;
  /** Its sessions that are still listed (not archived, not deleted). */
  count: number;
  /** Every session being moved is already in it. */
  current: boolean;
  nameRanges: MatchRange[];
}

/**
 * The Move to section view (design 07.13, 07.14): the sections whose name has
 * what is typed, each with its count and whether the sessions are already
 * there, and the name a new section would be created with: what is typed,
 * unless a section is already called that.
 */
export function sectionChoices(
  sections: readonly PaletteSection[],
  sessionIds: readonly string[],
  query: string,
  listed: (sessionId: string) => boolean,
): { choices: SectionChoice[]; current: PaletteSection | null; createName: string | null } {
  const wanted = normalize(query).trim();
  const inAll = (section: PaletteSection) => sessionIds.length > 0 && sessionIds.every((id) => section.sessions.includes(id));
  const choices = sections.flatMap((section): SectionChoice[] => {
    const at = wanted ? normalize(section.name).indexOf(wanted) : 0;
    if (at < 0) return [];
    return [{ section, count: section.sessions.filter(listed).length, current: inAll(section), nameRanges: wanted ? [{ start: at, end: at + wanted.length }] : [] }];
  });
  const name = query.trim().replace(/\s+/g, " ");
  const taken = sections.some((section) => normalize(section.name).trim() === wanted);
  return { choices, current: sections.find(inAll) ?? null, createName: name && !taken ? name : null };
}

export type PaletteNavigationKey = "ArrowDown" | "ArrowUp" | "Home" | "End";

/** Loop through selectable rows while headers and “more” controls stay outside the cursor. */
export function movePaletteSelection(current: number, count: number, key: PaletteNavigationKey): number {
  if (count <= 0) return -1;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "ArrowDown") return current < 0 || current >= count - 1 ? 0 : current + 1;
  return current <= 0 ? count - 1 : current - 1;
}
