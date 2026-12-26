import { useEffect, useMemo, useState, type ReactNode } from "react";
import { CircleDot, FolderGit2, ListChecks, Search } from "@/icons";
import { AutomationReadinessNote, useAutomationReadiness } from "@/components/automations/AutomationReadinessNote";
import { AUTOMATION_WARNING_NOTE } from "@/components/automations/automationFormStyles";
import { IssuePipelineSettingsDialog } from "@/components/issues/IssuePipelineSettingsDialog";
import { SessionAgentControls } from "@/components/session/SessionAgentControls";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogScrollArea, DialogTitle } from "@/components/ui/dialog";
import { OnyxSelect } from "@/components/ui/select";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { automationsApi, errorMessage, issues as issuesApi } from "@/lib/api";
import { AGENTS_HELD_TO_OWN_TOOLS } from "@/lib/automationReviews";
import { HERE, useAutomationPlace, useAutomationPlaces } from "@/lib/automationPlace";
import { labelProblem, PREPARE_PROMPT, starterMode, takerOf, takesByLabelAlone, TICKET_LABEL, TICKET_LABEL_LIMIT, ticketLabelOf, ticketLabels, ticketStarter, ticketTrigger, UPKEEP_LABEL, upkeepStarter, type StarterAgent } from "@/lib/automationStarters";
import { createAutomation } from "@/lib/automations";
import { cn } from "@/lib/cn";
import { modeLabel, useModels } from "@/lib/models";
import { pipelineLaunchDefaults, pipelineSettings } from "@/lib/issuePipeline";
import type { PipelineLaunch } from "@/lib/pipelineLaunch";
import { usePrefs } from "@/lib/prefs";
import { openNewSessionWithPrompt } from "@/lib/sessions";
import { defaultLaunchForAgent, launchDefaults, useSessionAgent } from "@/lib/useSessionAgent";
import type { Automation, AutomationInput } from "@/types/automations";

export type StarterKind = "tickets" | "upkeep";

const STARTERS: { kind: StarterKind | "prepare"; title: string; words: string; action: string; Icon: typeof CircleDot }[] = [
  { kind: "tickets", title: "Work on tickets", words: "Label a GitHub issue. An agent does the work, a second one reviews it, and it is merged as you decide.", action: "Set up", Icon: CircleDot },
  { kind: "upkeep", title: "Look for upkeep", words: "Once a week an agent looks for what went stale, and opens a few tickets for it.", action: "Set up", Icon: Search },
  { kind: "prepare", title: "Prepare a project", words: "An agent writes the rules for agents, and proves that your tests notice when one is broken.", action: "Start", Icon: ListChecks },
];

/** The automations most projects want, each a sentence away. */
export function AutomationStarters({ heading, onChoose }: { heading: string; onChoose: (kind: StarterKind) => void }) {
  return (
    <section aria-label={heading} data-testid="automation-starters">
      <h2 className="mb-2 px-1 text-xs font-medium text-muted-foreground">{heading}</h2>
      <ul className="grid gap-2.5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr))]">
        {STARTERS.map(({ kind, title, words, action, Icon }) => (
          <li key={kind} className="flex flex-col rounded-2xl border border-hairline bg-card/60 px-4 py-3.5">
            <div className="flex items-center gap-2 text-sm font-medium text-foreground"><Icon aria-hidden className="size-4 shrink-0 text-accent" /> {title}</div>
            <p className="mt-1 flex-1 text-xs leading-relaxed text-muted-foreground">{words}</p>
            <Button
              variant="secondary"
              size="sm"
              className="mt-3 self-start rounded-full px-3.5"
              aria-label={`${action}: ${title}`}
              onClick={() => (kind === "prepare" ? openNewSessionWithPrompt(PREPARE_PROMPT) : onChoose(kind))}
            >
              {action}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

type Merging = "person" | "trial" | "auto";

const DAYS = [
  { value: "MO", label: "Monday" }, { value: "TU", label: "Tuesday" }, { value: "WE", label: "Wednesday" }, { value: "TH", label: "Thursday" },
  { value: "FR", label: "Friday" }, { value: "SA", label: "Saturday" }, { value: "SU", label: "Sunday" },
];

/** Words of the sentence, wrapping between its pickers. */
function Sentence({ children }: { children: ReactNode }) {
  return <div className="text-sm leading-10 text-foreground [&>*]:align-middle [&>button]:inline-flex">{children}</div>;
}

function LabelInput({ value, onChange, name }: { value: string; onChange: (next: string) => void; name: string }) {
  return (
    <input
      aria-label={name}
      value={value}
      size={Math.max(8, Math.min(28, value.length + 1))}
      spellCheck={false}
      autoCapitalize="off"
      autoCorrect="off"
      aria-invalid={!!labelProblem(value, TICKET_LABEL_LIMIT) || undefined}
      onChange={(event) => onChange(event.target.value)}
      className="h-8 min-w-0 rounded-xl border border-hairline bg-card/80 px-3 font-mono text-xs text-foreground outline-none transition-colors hover:border-hairline-strong focus:border-ring/50 focus:ring-2 focus:ring-ring/20 aria-[invalid=true]:border-destructive/60"
    />
  );
}

/**
 * One sentence instead of the whole editor. What it leaves out starts as the
 * editor would have it, and "All settings" opens that with what was chosen here.
 */
export function AutomationStarterDialog({ kind, automations, onOpenChange, onSaved, onAllSettings }: {
  kind: StarterKind;
  /** Every automation there is, for a label two would answer to and for the one that takes the tickets. */
  automations: Automation[];
  onOpenChange: (open: boolean) => void;
  onSaved: (automation: Automation) => void;
  onAllSettings: (input: AutomationInput) => void;
}) {
  const prefs = usePrefs();
  const places = useAutomationPlaces();
  const [placeId, setPlaceId] = useState(HERE);
  const place = useAutomationPlace(placeId);
  const projects = place.projects.filter((project) => !project.folder);
  const [chosenProject, setChosenProject] = useState<string | null>(null);
  const project = projects.find((each) => each.path === chosenProject) ?? projects.find((each) => each.path === prefs.lastProject) ?? projects[0] ?? null;
  const projectPath = project?.path ?? "";

  const launch = launchDefaults(prefs);
  const models = useModels();
  const [picked, setPicked] = useState<Omit<StarterAgent, "projectPath"> | null>(null);
  const started = useMemo(() => {
    // Both kinds work on what others wrote, with nobody looking at it first.
    const offered = place.harnesses.filter((each) => each.available && AGENTS_HELD_TO_OWN_TOOLS.includes(each.id));
    const harness = offered.find((each) => each.id === launch.harness) ?? offered[0];
    if (!harness) return { harness: "", model: "", effort: null, mode: starterMode("") };
    const preferred = defaultLaunchForAgent(harness.id, prefs).model;
    const own = models.filter((model) => model.harness === harness.id);
    return { harness: harness.id, model: (own.find((model) => model.id === preferred) ?? own.find((model) => model.isDefault))?.id ?? "", effort: null, mode: starterMode(harness.id) };
  }, [place.harnesses, launch.harness, models, prefs]);
  const chosen = picked && place.harnesses.some((each) => each.id === picked.harness) ? picked : started;
  const selection = useSessionAgent(place.harnesses, placeId === HERE, place.client, {
    value: { harness: chosen.harness, model: chosen.model, effort: chosen.effort, permissionMode: chosen.mode },
    onChange: (next) => setPicked({ harness: next.harness, model: next.model, effort: next.effort, mode: next.permissionMode }),
    preserveUnavailableModel: true,
    allowDefaultEffort: true,
    bypassWarning: true,
  });
  const agent: StarterAgent = { projectPath, harness: chosen.harness, model: selection.modelId, effort: selection.effort, mode: chosen.mode };

  // ---- the repository its issues are in
  const [found, setFound] = useState<{ projectPath: string; repo: string | null } | null>(null);
  const here = placeId === HERE;
  useEffect(() => {
    if (!here || !projectPath) return;
    let live = true;
    issuesApi.githubRepo(projectPath).then((repo) => live && setFound({ projectPath, repo }), () => live && setFound({ projectPath, repo: null }));
    return () => {
      live = false;
    };
  }, [here, projectPath]);

  // ---- tickets
  const settings = pipelineSettings(project);
  const unread = !here && !!project && !project.issuePipeline;
  const [label, setLabel] = useState(TICKET_LABEL);
  /** The search whose present issues are to start as well: another label or project asks anew. */
  const [alsoExisting, setAlsoExisting] = useState<string | null>(null);
  const [mergingChoice, setMerging] = useState<Merging | null>(null);
  const defaults = pipelineLaunchDefaults(settings, true);
  const mayMerge = !settings.trial && !settings.requirePerson;
  const mergingDefault: Merging = settings.trial ? "trial" : defaults.autoMerge ? "auto" : "person";
  const merging: Merging = mergingChoice === "auto" && !mayMerge ? mergingDefault : mergingChoice === "trial" && !settings.trial ? mergingDefault : (mergingChoice ?? mergingDefault);
  const pipeline: PipelineLaunch = {
    autoMerge: merging === "auto",
    resolveConflicts: defaults.resolveConflicts,
    ...(settings.trial ? { trial: merging === "trial" } : {}),
    ...(defaults.fixChecks ? { fixChecks: true } : {}),
  };

  // ---- upkeep
  const [day, setDay] = useState("MO");
  const [maxOpen, setMaxOpen] = useState(3);
  /** The repository a person said yes for: another one asks anew. */
  const [handOnIn, setHandOnIn] = useState<string | null>(null);

  const draft: AutomationInput = kind === "tickets"
    ? ticketStarter(agent, project?.name ?? "", ticketTrigger("", label, false), pipeline)
    : upkeepStarter(agent, project?.name ?? "", { repo: "", day, maxOpen, startLabel: null });
  const readiness = useAutomationReadiness(draft, !!project && !place.unavailable);
  const repo = here ? (found?.projectPath === projectPath ? found.repo : undefined) : (readiness.report?.repository ?? (readiness.report ? null : undefined));

  const query = ticketTrigger(repo ?? "", label, false).query;
  const labelWrong = kind === "tickets" ? labelProblem(label, TICKET_LABEL_LIMIT) : null;
  // The issues that have the label already: they start only when asked for.
  const [existing, setExisting] = useState<{ key: string; count: number } | null>(null);
  const existingKey = `${repo} ${query}`;
  useEffect(() => {
    if (kind !== "tickets" || !here || !repo || labelWrong) return;
    let live = true;
    const timer = window.setTimeout(() => {
      automationsApi.issuePreview(projectPath, repo, query).then((issues) => live && setExisting({ key: existingKey, count: issues.length }), () => {});
    }, 300);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [kind, here, repo, labelWrong, projectPath, query, existingKey]);
  const waiting = existing?.key === existingKey ? existing.count : 0;

  const onRepo = repo ? automations.filter((automation) => ticketLabelOf(automation, repo)) : [];
  const twin = kind === "tickets" ? onRepo.find((automation) => ticketLabelOf(automation, repo!)!.toLowerCase() === label.trim().toLowerCase()) : undefined;
  const upkeepTwin = kind === "upkeep" && repo ? automations.find((automation) => automation.tickets?.repo.toLowerCase() === repo.toLowerCase()) : undefined;
  // One that starts on these tickets as they are, with nothing left to say yes to.
  const takesAnyway = kind === "upkeep" && repo ? takerOf(automations.filter((automation) => automation.enabled), repo, [UPKEEP_LABEL]) : undefined;
  const taker = takesAnyway ? undefined : onRepo.find((automation) => automation.enabled && takesByLabelAlone(automation, repo!));
  const handOn = !!repo && handOnIn === repo;
  const startLabel = handOn && taker ? ticketLabelOf(taker, repo!) : null;

  const input: AutomationInput = {
    ...(kind === "tickets"
      ? ticketStarter(agent, project?.name ?? "", ticketTrigger(repo ?? "", label, alsoExisting === existingKey && waiting > 0), pipeline)
      : upkeepStarter(agent, project?.name ?? "", { repo: repo ?? "", day, maxOpen, startLabel })),
    enabled: !readiness.held,
  };

  const problem = place.unavailable
    ?? (!project ? "Add a Git project first." : null)
    ?? (!chosen.harness ? (place.loading ? "Reading which agents are there…" : "This needs Claude Code, Codex, Gemini or Antigravity, and none of them is installed there.") : null)
    ?? (AGENTS_HELD_TO_OWN_TOOLS.includes(chosen.harness) ? null : "Choose Claude Code, Codex, Gemini or Antigravity: TerminalX can hold them to their own tools while they work on what others wrote.")
    ?? (repo === undefined ? "Reading the project's repository…" : repo === null ? "This project has no GitHub repository. For Linear or Jira, use all settings." : null)
    ?? (kind === "tickets" && unread ? `${place.name} has not said yet how Autopilot treats this project.` : null)
    ?? (kind === "tickets" && !settings.enabled ? "Autopilot is off for this project, so nothing would follow the agent's work." : null)
    ?? labelWrong
    ?? (twin ? (twin.enabled ? `“${twin.name}” starts on this label already.` : `“${twin.name}” has this label already. It is switched off.`) : null)
    // A runtime from before this saves the rest, and would look every week and open nothing.
    ?? (kind === "upkeep" && !here && readiness.report && !readiness.report.tickets ? `${place.name} needs an update of TerminalX before it can open tickets.` : null)
    ?? (upkeepTwin ? `“${upkeepTwin.name}” looks after this repository already.` : null);

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [autopilotOpen, setAutopilotOpen] = useState(false);
  const save = async () => {
    if (problem || saving) return;
    setSaving(true);
    setError(null);
    try {
      // Without the label on GitHub nobody could put it on an issue.
      const labels = kind === "tickets" ? ticketLabels(input.issueTrigger!) : input.tickets!.labels;
      await issuesApi.ensureLabels(here ? projectPath : "", repo!, labels);
      onSaved(await createAutomation(input));
      onOpenChange(false);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  };

  const projectOptions = projects.map((each) => ({ value: each.path, label: each.name }));
  const projectPicker = <OnyxSelect aria-label="Project" variant="pill" leadingIcon={<FolderGit2 />} value={projectPath} onValueChange={(next) => setChosenProject(next)} options={projectOptions} />;
  const title = kind === "tickets" ? "Work on tickets" : "Look for upkeep";

  return (
    <Dialog open onOpenChange={(open) => !saving && onOpenChange(open)}>
      <DialogContent layout="pinned" width="max-w-[38rem]" className="rounded-[24px] border border-hairline-strong bg-popover p-0 shadow-elevated">
        <div className="px-6 pt-5">
          <DialogTitle className="text-base font-semibold">{title}</DialogTitle>
          <DialogDescription className="mt-1 text-xs text-muted-foreground">
            {kind === "tickets" ? "Read the sentence and change what does not fit. The rest is set for you." : "The agent looks and proposes; TerminalX opens the tickets. No code is changed."}
          </DialogDescription>
        </div>
        <DialogScrollArea aria-label="What it does" className="mr-0 rounded-none px-6 py-4">
          {/* What is being saved is not changed under way. */}
          <fieldset disabled={saving} className="contents">
          {kind === "tickets" ? (
            <Sentence>
              When an issue in {projectPicker} gets the label <LabelInput name="Label" value={label} onChange={setLabel} /> an agent works on it and opens a pull request. A second agent reviews it. Then{" "}
              <OnyxSelect
                aria-label="Who merges"
                variant="pill"
                value={merging}
                onValueChange={(next) => setMerging(next as Merging)}
                options={[
                  { value: "person", label: "I merge it" },
                  ...(settings.trial ? [{ value: "trial", label: "I merge it, and see what Autopilot would do" }] : []),
                  { value: "auto", label: "it is merged by itself", disabled: !mayMerge },
                ]}
              />.
            </Sentence>
          ) : (
            <Sentence>
              Every <OnyxSelect aria-label="Day" variant="pill" value={day} onValueChange={setDay} options={DAYS} /> an agent looks through {projectPicker} for rules that are no longer true, tests that do not hold, risky dependencies and dead code. At most{" "}
              <OnyxSelect aria-label="Tickets open at once" variant="pill" value={String(maxOpen)} onValueChange={(next) => setMaxOpen(Number(next))} options={[1, 2, 3, 5, 10].map((count) => ({ value: String(count), label: count === 1 ? "1 ticket" : `${count} tickets` }))} />{" "}
              of its own are open at once, with the label <code className="rounded-lg bg-well px-2 py-0.5 font-mono text-xs">{UPKEEP_LABEL}</code>.
            </Sentence>
          )}

          {kind === "tickets" && settings.enabled && merging === "auto" && (
            <p className="mt-3 text-xs leading-relaxed text-muted-foreground">Merged only once the review has passed and the checks are green. What the Autopilot settings keep for a person still waits for you.</p>
          )}
          {kind === "tickets" && project && !unread && (!settings.enabled || !mayMerge) && (
            <div role="note" className={cn(AUTOMATION_WARNING_NOTE, "mt-3 flex flex-wrap items-center justify-between gap-2")}>
              <span className="min-w-0 flex-1">
                {!settings.enabled ? "Autopilot is off for this project." : settings.trial ? "This project is in Trial, so nothing is merged by itself yet." : "In this project a person does the merge."}
              </span>
              <Button type="button" variant="outline" size="xs" onClick={() => setAutopilotOpen(true)}>Autopilot settings</Button>
            </div>
          )}
          {kind === "tickets" && waiting > 0 && !twin && (
            <Checkbox className="mt-3 text-xs text-foreground" label="Also start on the issues that have the label now" checked={alsoExisting === existingKey} onChange={(on) => setAlsoExisting(on ? existingKey : null)}>
              {waiting === 1 ? "Also start on the issue that has the label now" : `Also start on the ${waiting >= 50 ? "50 or more" : waiting} issues that have the label now`}
            </Checkbox>
          )}
          {takesAnyway && !upkeepTwin && (
            <div role="note" className={`${AUTOMATION_WARNING_NOTE} mt-3`}>
              “{takesAnyway.name}” starts on these tickets by itself, so an agent works on them before anybody has read them.{takesAnyway.pipeline?.autoMerge ? " What passes the review is merged without anybody having asked for it." : ""} Switch it off, or let it ask for a label of its own, if you want to read them first.
            </div>
          )}
          {kind === "upkeep" && repo && !upkeepTwin && !takesAnyway && (
            taker ? (
              <Checkbox className="mt-3 text-xs text-foreground" label="Have the tickets worked on at once" checked={handOn} onChange={(on) => setHandOnIn(on ? repo : null)}>
                Have them worked on at once: they get the label <code className="font-mono">{ticketLabelOf(taker, repo)}</code>, which “{taker.name}” starts on. Nobody reads a ticket before that{taker.pipeline?.autoMerge ? ", and what passes the review is merged without anybody having asked for it" : ""}.
              </Checkbox>
            ) : (
              <p className="mt-3 text-xs leading-relaxed text-muted-foreground">You read the tickets and decide what is done with them. In a public repository everybody can read them.</p>
            )
          )}

          <div className="mt-5 flex flex-wrap items-center gap-2">
            <span className="mr-1 text-xs text-muted-foreground">Agent</span>
            {places.length > 1 && (
              <OnyxSelect
                aria-label="Runs on"
                variant="pill"
                value={placeId}
                onValueChange={(next) => {
                  setPlaceId(next);
                  setChosenProject(null);
                  setPicked(null);
                }}
                options={places.map((each) => ({ value: each.id, label: each.note ? `${each.name} · ${each.note}` : each.name, disabled: !!each.unavailable }))}
              />
            )}
            <SessionAgentControls selection={selection} disabled={saving} />
          </div>
          <p className="mt-2 text-2xs leading-relaxed text-faint">
            Runs in {modeLabel(chosen.mode)}, each time in a worktree of its own. {here ? "Only while this computer is awake." : `On ${place.name}, also with this computer asleep.`}
          </p>
          </fieldset>
          {project && !place.unavailable && <AutomationReadinessNote state={readiness} place={place.name} onAutopilot={() => setAutopilotOpen(true)} />}
        </DialogScrollArea>
        <div className="flex flex-wrap items-center gap-2 border-t border-hairline px-6 py-3.5">
          <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={() => onAllSettings({ ...input, enabled: true })}>All settings</Button>
          <span role="status" className={cn("min-w-0 flex-1 text-right text-2xs", error ? "text-destructive" : "text-muted-foreground")}>{error ?? problem}</span>
          <Button type="button" variant="secondary" size="sm" disabled={saving} onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button type="button" size="sm" disabled={!!problem || saving} onClick={() => void save()}>
            {saving && <ProcessingMark tone="current" decorative className="size-3" />} {readiness.held ? "Save switched off" : "Turn on"}
          </Button>
        </div>
      </DialogContent>
      {autopilotOpen && project && (
        <IssuePipelineSettingsDialog project={{ path: project.path, name: project.name, issuePipeline: project.issuePipeline ?? undefined }} open onOpenChange={setAutopilotOpen} />
      )}
    </Dialog>
  );
}
