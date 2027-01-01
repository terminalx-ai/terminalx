import { useCallback, useEffect, useMemo, useState, type KeyboardEvent } from "react";
import { FolderGit2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Page, PageHeader, Row, Rows, Section, StateWord, Steps, type Step } from "@/components/ui/page";
import { checkAgentReadiness, onReadiness, type AgentReadiness } from "@/lib/agentReadiness";
import { errorMessage } from "@/lib/api";
import { chooseMode } from "@/lib/dialogs";
import { homeShort, useHome } from "@/lib/homePath";
import { FIRST_RUN_PERMISSION_MODE, PERMISSION_MODES, pickerMode } from "@/lib/models";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { attachProject, chooseProjectFolder, openProjectStart, projectStart, type FoundProject } from "@/lib/projectStart";
import { completeQuickSetup, dismissQuickSetup, holdSetupGuide, setSetupProgress, useSetupProgress, type SetupStepId } from "@/lib/quickSetup";
import { openNewSessionWithPrompt, refreshHarnesses, useSessionStore } from "@/lib/sessions";
import { peekWorkStatus } from "@/lib/startupCache";
import { starterTasks, useTopEntries } from "@/lib/starterTasks";
import { cn } from "@/lib/cn";
import type { HarnessInfo } from "@/types/session";
import { SetupAgents } from "./SetupAgents";
import { SetupExtras } from "./SetupExtras";
import { SystemAccess } from "./SystemAccess";

export const STARTER_SWARM_PROMPT =
  "/swarm Inspect this repository, map the key modules and tests, and suggest high-impact improvements.";

const ORDER: SetupStepId[] = ["agent", "project", "access", "task"];
const AGENT_NAMES: Record<string, string> = { claude: "Claude Code", codex: "Codex" };

type OpenSettings = (tab?: "agents" | "machines" | "shortcuts") => void;

/** Every agent's answer, and whether the first look is still going on. */
function useAgents(harnesses: readonly HarnessInfo[]) {
  const [readiness, setReadiness] = useState<Record<string, AgentReadiness>>({});
  const [checking, setChecking] = useState(false);
  const [looked, setLooked] = useState(false);
  const available = harnesses.filter((harness) => harness.available).map((harness) => harness.id).join(",");
  const probe = useCallback(async (ids: string[]) => {
    setChecking(true);
    try {
      await Promise.all(ids.map(async (id) => {
        const value = await checkAgentReadiness(id).catch((): AgentReadiness => ({ state: "unknown", checkedAt: null, version: null }));
        setReadiness((before) => ({ ...before, [id]: value }));
      }));
    } finally {
      setChecking(false);
    }
  }, []);
  const known = harnesses.length > 0;
  useEffect(() => {
    if (!known) return;
    void probe(available ? available.split(",") : []).then(() => setLooked(true));
  }, [available, known, probe]);
  // A sign-in that ends anywhere in the window is an answer here too.
  useEffect(() => onReadiness((id, value) => setReadiness((before) => ({ ...before, [id]: value }))), []);
  const recheck = useCallback(async () => {
    setChecking(true);
    await refreshHarnesses().catch(() => {});
    await probe(available ? available.split(",") : []);
  }, [available, probe]);
  return { readiness, checking, looked, recheck };
}

/**
 * The way from nothing to a first task: an agent, a project, how much it may do, a task. What is already there is
 * found and ticked, so most people press two or three things. Any step can be opened again or left out.
 */
export function SetupGuide({ onOpenSettings, onDone }: { onOpenSettings?: OpenSettings; onDone?: () => void }) {
  const store = useSessionStore();
  const prefs = usePrefs();
  const home = useHome();
  const progress = useSetupProgress();
  const harnesses = useMemo(() => (Array.isArray(store.harnesses) ? store.harnesses : []), [store.harnesses]);
  const agents = useAgents(harnesses);
  const [found, setFound] = useState<FoundProject[]>([]);
  const [adding, setAdding] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const projects = useMemo(() => (Array.isArray(store.projects) ? store.projects.filter((project) => !project.archived) : []), [store.projects]);
  // The one just added, or the one used last.
  const project = projects.find((entry) => entry.path === prefs.lastProject) ?? projects[0] ?? null;
  const entries = useTopEntries(project?.path ?? null);
  useEffect(() => {
    let live = true;
    projectStart.found().then((list) => { if (live && Array.isArray(list)) setFound(list); }, () => { /* Then a folder is chosen by hand. */ });
    return () => { live = false; };
  }, []);

  const ready = harnesses.filter((harness) => harness.available && agents.readiness[harness.id]?.state === "ready");
  const chosen = (prefs.lastAgentChosen && ready.find((harness) => harness.id === prefs.lastAgent)) || ready[0] || null;
  const mode = pickerMode(prefs.lastMode)?.id ?? FIRST_RUN_PERMISSION_MODE;

  const done: Record<SetupStepId, boolean> = {
    agent: ready.length > 0,
    project: projects.length > 0,
    access: progress.accessChosen || prefs.onboardingStatus === "completed",
    task: false,
  };
  const passed = (id: SetupStepId) => done[id] || (id === "agent" && progress.agentPassed);
  const now = progress.picked ?? ORDER.find((id) => !passed(id)) ?? "task";
  /** The open step is dealt with: on to the first that is not. */
  const next = (change: Parameters<typeof setSetupProgress>[0] = {}) => setSetupProgress({ picked: null, ...change });

  const add = async (choose: () => Promise<string | null>) => {
    setError(null);
    try {
      const path = await choose();
      if (!path) return;
      setAdding(path);
      await attachProject(path, { openSession: false });
      next();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setAdding(null);
    }
  };
  const start = (prompt: string) => {
    completeQuickSetup();
    onDone?.();
    openNewSessionWithPrompt(prompt, project ? { projectPath: project.path } : { chat: true });
  };

  const known = new Set((store.projects ?? []).map((entry) => entry.path));
  const offers = found.filter((entry) => !known.has(entry.path)).slice(0, 4);
  const tasks = starterTasks({ project, status: project ? peekWorkStatus(project.path) : null, entries, worked: !!project && (store.sessions ?? []).some((session) => session.projectPath === project.path) });

  const content: Record<SetupStepId, Pick<Step, "title" | "note" | "content">> = {
    agent: {
      title: done.agent ? "Agent" : "Choose an agent",
      note: now !== "agent"
        ? done.agent ? `${chosen!.name} is ready` : "Not set up yet"
        : ready.length ? "Press the one new sessions should start with." : agents.looked ? "TerminalX runs the coding agents you already use, with your own login." : "Looking for the ones you already have…",
      content: <div data-testid="setup-step-agent">
        <SetupAgents harnesses={harnesses} readiness={agents.readiness} checking={agents.checking} chosen={chosen?.id ?? null}
          onChoose={(id) => setPrefs({ lastAgent: id, lastAgentChosen: true })} onRecheck={() => void agents.recheck()}
          onOpenSettings={onOpenSettings ? () => onOpenSettings("agents") : undefined}>
          {ready.length
            ? <Button data-testid="setup-continue" onClick={() => next()}>Continue</Button>
            : <Button variant="secondary" data-testid="setup-pass-agent" onClick={() => next({ agentPassed: true })}>Do this later</Button>}
        </SetupAgents>
      </div>,
    },
    project: {
      title: done.project ? "Project" : "Add a project",
      note: now !== "project" ? (project ? project.name : undefined) : "A folder with your code. It stays where it is.",
      content: <div data-testid="setup-step-project" className="@container/page flex flex-col gap-3">
        {offers.length > 0 && (
          <Rows label="Found on this computer" data-testid="setup-found-projects">
            {offers.map((entry) => (
              <Row key={entry.path} lead={<FolderGit2 aria-hidden />} title={entry.name} openLabel={`Add ${entry.name}`}
                note={<span className="font-mono" title={entry.path}>{homeShort(entry.path, home)}</span>}
                state={adding === entry.path ? <StateWord tone="working" live>Adding</StateWord> : undefined}
                meta={`Used with ${entry.agents.map((id) => AGENT_NAMES[id] ?? id).join(", ")}`}
                onOpen={adding ? undefined : () => void add(async () => entry.path)} />
            ))}
          </Rows>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <Button data-testid="setup-open-folder" disabled={!!adding} onClick={() => void add(chooseProjectFolder)}>Choose a folder…</Button>
          <Button variant="secondary" data-testid="setup-clone" disabled={!!adding} onClick={() => openProjectStart("github")}>Get one from GitHub…</Button>
          <Button variant="ghost" disabled={!!adding} onClick={() => openProjectStart("quick")}>Start an empty one…</Button>
          {done.project && <Button variant="ghost" onClick={() => next()}>Keep {project!.name}</Button>}
        </div>
        {error && <p role="alert" className="text-body text-destructive">{error}</p>}
      </div>,
    },
    access: {
      title: done.access ? "What it may do without asking" : "Choose what it may do without asking",
      note: now !== "access" ? (done.access ? pickerMode(mode)?.label : undefined) : "You can change this in every session, at any time.",
      content: <div data-testid="setup-step-access" className="flex flex-col gap-3">
        <AccessChoice mode={mode} onChoose={(id) => chooseMode(chosen?.id ?? prefs.lastAgent ?? "claude", id, (agreed) => setPrefs({ lastMode: agreed }))} />
        <div><Button data-testid="setup-continue" onClick={() => next({ accessChosen: true })}>Continue</Button></div>
      </div>,
    },
    task: {
      title: "Try a first task",
      note: now === "task" ? (project ? `In ${project.name}. You can change the words before you send them.` : "You can change the words before you send them.") : undefined,
      content: <div data-testid="setup-step-task" className="@container/page flex flex-col gap-3">
        <Rows label="First tasks">
          {tasks.map((task) => <Row key={task.id} data-testid={`setup-task-${task.id}`} title={task.label} note={task.note} onOpen={() => start(task.prompt)} />)}
          {project && project.kind !== "folder" && (
            <Row data-testid="setup-task-swarm" title="Map it with several agents" note="They split the repository between them and suggest what to improve. Uses more of your plan" onOpen={() => start(STARTER_SWARM_PROMPT)} />
          )}
        </Rows>
        <div><Button data-testid="setup-finish" onClick={() => start("")}>Write my own</Button></div>
      </div>,
    },
  };

  return (
    <div data-testid="setup-guide" className="flex min-w-0 flex-col gap-8">
      <Steps
        steps={ORDER.map((id) => ({ id, ...content[id], state: id === now ? "now" : done[id] ? "done" : "later" }))}
        onPick={(id) => setSetupProgress({ picked: id as SetupStepId })}
      />
      <div className="flex flex-col gap-1 border-t border-hairline pt-4">
        <Section fold title="More to set up" note="None of it is needed to start"><SetupExtras agent={(prefs.lastAgentChosen && prefs.lastAgent) || chosen?.id || null} onOpenSettings={onOpenSettings} /></Section>
        <Section fold title="What TerminalX may use on this computer" data-testid="setup-system-access"><SystemAccess /></Section>
      </div>
    </div>
  );
}

/** How far an agent may go by itself, from the most careful to the least. One is always chosen; arrows move the choice. */
function AccessChoice({ mode, onChoose }: { mode: string; onChoose: (id: string) => void }) {
  // Plan is a way to do one task, not how someone wants to work from now on: it is offered only when it is what is set.
  const modes = PERMISSION_MODES.filter((entry) => entry.id !== "plan" || mode === "plan");
  const onKey = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const to = modes[(modes.findIndex((entry) => entry.id === mode) + step + modes.length) % modes.length];
    event.currentTarget.querySelector<HTMLButtonElement>(`[data-mode="${to.id}"]`)?.focus();
    onChoose(to.id);
  };
  return (
    <div role="radiogroup" aria-label="What it may do without asking" onKeyDown={onKey} className="-mx-2 flex flex-col">
      {modes.map((entry) => {
        const on = entry.id === mode;
        return (
          <button key={entry.id} type="button" role="radio" aria-checked={on} tabIndex={on ? 0 : -1} data-mode={entry.id} onClick={() => onChoose(entry.id)}
            className="flex items-start gap-3 rounded-lg px-3 py-2.5 text-start outline-none hover:bg-(--control) focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/45">
            <span aria-hidden className={cn("mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border", on ? "border-foreground" : "border-muted-foreground/60")}>
              {on && <span className="size-2 rounded-full bg-foreground" />}
            </span>
            <span className="min-w-0">
              <span className="block text-body font-medium text-foreground">{entry.label}{entry.id === FIRST_RUN_PERMISSION_MODE && <span className="ms-2 text-support font-normal text-muted-foreground">Good to start with</span>}</span>
              <span className="block text-support text-muted-foreground">{entry.hint}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

const LEAD = "About a minute. Leave out what you like: all of it is in Settings too.";

/** Home on a first run. */
export function SetupGuidePage({ onOpenSettings }: { onOpenSettings?: OpenSettings }) {
  useEffect(() => holdSetupGuide(), []);
  return (
    <Page width="reading" data-testid="setup-guide-page">
      <PageHeader title="Set up TerminalX" lead={LEAD} actions={<Button variant="ghost" data-testid="setup-skip" onClick={dismissQuickSetup}>Skip for now</Button>} />
      <SetupGuide onOpenSettings={onOpenSettings} />
    </Page>
  );
}

/** The same guide over whatever is open, from Settings, Help or the command palette. */
export function SetupGuideDialog({ open, onOpenChange, onOpenSettings }: { open: boolean; onOpenChange: (open: boolean) => void; onOpenSettings?: OpenSettings }) {
  const close = () => { dismissQuickSetup(); onOpenChange(false); };
  return (
    <Dialog open={open} onOpenChange={(next) => { if (next) onOpenChange(true); else close(); }}>
      <DialogContent width="max-w-[40rem]" data-testid="setup-guide-dialog">
        <DialogHeader className="pe-8">
          <DialogTitle className="text-heading font-semibold">Set up TerminalX</DialogTitle>
          <DialogDescription className="text-support text-muted-foreground">{LEAD}</DialogDescription>
        </DialogHeader>
        <SetupGuide onOpenSettings={onOpenSettings ? (tab) => { close(); onOpenSettings(tab); } : undefined} onDone={() => onOpenChange(false)} />
      </DialogContent>
    </Dialog>
  );
}
