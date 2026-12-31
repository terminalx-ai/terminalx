import { automates, usePipelineLaunch, pipelineSettings } from "@/lib/pipelineLaunch";
import { overlayOrPopoverOpen } from "@/lib/hotkeys";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { ChevronDown, ChevronRight, CircleAlert, Clock3, FolderGit2, Monitor, X } from "@/icons";
import { StateWord } from "@/components/ui/page";
import { bindingText } from "@/lib/shortcuts";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { IssuePipelineSettingsDialog } from "@/components/issues/IssuePipelineSettingsDialog";
import { SessionAgentControls } from "@/components/session/SessionAgentControls";
import { defaultLaunchForAgent, launchDefaults, useSessionAgent } from "@/lib/useSessionAgent";
import { AgentMark } from "@/components/AgentMark";
import { Button } from "@/components/ui/button";
import { Checkbox, Switch } from "@/components/ui/controls";
import { Dialog, DialogContent, DialogDescription, DialogScrollArea, DialogTitle } from "@/components/ui/dialog";
import { OnyxSelect, OnyxTimePicker, OnyxTimezonePicker } from "@/components/ui/select";
import { IssueListItem } from "@/components/issues/IssueListItem";
import { AutomationSourceFields, defaultLinearTrigger, defaultPullRequestTrigger, eventTriggerReady, isValidGithubRepo, RunsPerDayField, runsPerDayValid } from "@/components/automations/AutomationSourceFields";
import { PrecheckSection, precheckReady } from "@/components/automations/PrecheckSection";
import {
  AUTOMATION_INPUT,
  AUTOMATION_LABEL,
  AUTOMATION_SECTION_TITLE,
  AUTOMATION_TOGGLE_ROW,
  AUTOMATION_WARNING_NOTE,
  BoundedNumberInput,
} from "@/components/automations/automationFormStyles";
import { automationsApi, errorMessage, issues as issuesApi, type Issue } from "@/lib/api";
import {
  cronForInterval,
  describeCronWeekdays,
  describeSchedule,
  INTERVAL_PRESETS,
  isValidFiveFieldCron,
  isValidOnceDate,
  isValidTimezone,
  parseIntervalCron,
  supportedTimezones,
  utcIsoForZonedWallTime,
  zonedWallParts,
} from "@/lib/automationSchedule";
import promptTokens from "@/lib/automationPromptTokens.json";
import { createAutomation, updateAutomation, useAutomationStore } from "@/lib/automations";
import { labelProblem, takerOf, UPKEEP_LABEL } from "@/lib/automationStarters";
import { deleteAutomationDraft, saveAutomationDraft, type AutomationDraft } from "@/lib/automationDrafts";
import { chooseInApp, confirmInApp } from "@/lib/confirm";
import { showError } from "@/lib/errorToasts";
import { BYPASS_MODE, DEFAULT_AUTOMATION_MODE, bypassEffect, modeLabel, useModels } from "@/lib/models";
import { usePrefs } from "@/lib/prefs";
import { usePromptTextProps } from "@/lib/autocorrect";
import { openNewSessionWithPrompt } from "@/lib/sessions";
import { AutomationReadinessNote, leadsToAutopilot, saveProblem, useAutomationReadiness } from "@/components/automations/AutomationReadinessNote";
import { HERE, placeIdOf, useAutomationPlace, useAutomationPlaces } from "@/lib/automationPlace";
import { cn } from "@/lib/cn";
import type { AutomationSentence } from "@/lib/automationSentence";
import type { Automation, AutomationInput, AutomationIssueReport, AutomationIssueTrigger, AutomationSchedule, SchedulePreset } from "@/types/automations";

function localTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function splitLabels(value: string): string[] {
  return value.split(",").map((label) => label.trim()).filter(Boolean);
}

/**
 * A comma-separated list typed as text. Keeps the raw text as typed so trailing
 * commas and spaces stay while typing; the parsed list is emitted on each change.
 */
function LabelListInput({ value, onChange, placeholder }: { value: string[]; onChange: (next: string[]) => void; placeholder?: string }) {
  const [text, setText] = useState(() => value.join(", "));
  const serialized = value.join("\n");
  useEffect(() => {
    if (splitLabels(text).join("\n") !== serialized) setText(value.join(", "));
  }, [serialized]);
  return (
    <input
      value={text}
      onChange={(event) => {
        setText(event.target.value);
        onChange(splitLabels(event.target.value));
      }}
      className={AUTOMATION_INPUT}
      placeholder={placeholder}
    />
  );
}

function toLocalDateTimeValue(iso: string): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

type TriggerKind = "schedule" | "issues" | "linear" | "pullRequests";
type CadenceChoice = SchedulePreset | "interval" | "once" | "cron";
type WorkspaceModeChoice = "newWorktree" | "session-reuse" | "session-new";

function defaultOnceIso(): string {
  const ahead = Date.now() + 60 * 60_000;
  const rounded = Math.ceil(ahead / (15 * 60_000)) * (15 * 60_000);
  return new Date(rounded).toISOString();
}

function initialOnceParts(schedule: AutomationSchedule): { date: string; time: string } {
  const tz = isValidTimezone(schedule.timezone) ? schedule.timezone : "UTC";
  return (
    zonedWallParts(schedule.dtstart, tz) ??
    zonedWallParts(defaultOnceIso(), tz) ?? { date: new Date().toISOString().slice(0, 10), time: "09:00" }
  );
}

function initialCadenceFor(schedule: AutomationSchedule): CadenceChoice {
  if (schedule.kind === "once") return "once";
  if (schedule.kind === "cron") {
    const interval = parseIntervalCron(schedule.cron);
    if (interval && INTERVAL_PRESETS.some((p) => p.interval.unit === interval.unit && p.interval.every === interval.every)) {
      return "interval";
    }
    return "cron";
  }
  return schedule.preset ?? "daily";
}

export interface AutomationEditorPrefill {
  projectPath: string;
  repo: string;
  query: string;
  label?: string;
  /** Everything a short form has settled already: the editor starts from it. */
  input?: AutomationInput;
  /** A sentence with its timing read out of it: the rest starts as for any new one. */
  said?: AutomationSentence;
}

/**
 * The variables each source's runs fill in, from the list the backend's prompt renderers are tested against
 * (`every_prompt_token_the_editor_offers_is_filled_by_its_source`), so the editor never offers one a run leaves as typed.
 */
const PROMPT_TOKENS: Record<Exclude<TriggerKind, "schedule">, string[]> = {
  issues: promptTokens.issues.map((name) => `{{${name}}}`),
  linear: promptTokens.linear.map((name) => `{{${name}}}`),
  pullRequests: promptTokens.pullRequests.map((name) => `{{${name}}}`),
};

interface StarterTemplate {
  id: string;
  label: string;
  name: string;
  prompt: string;
  apply: (isGit: boolean, current: AutomationInput) => Partial<AutomationInput>;
}

/** Asks for nothing: the session is there for the question that comes before it. */
const TRUST_PROMPT = "Reply with OK. Change nothing.";

const WEEK = [
  { code: "MO", label: "Monday" },
  { code: "TU", label: "Tuesday" },
  { code: "WE", label: "Wednesday" },
  { code: "TH", label: "Thursday" },
  { code: "FR", label: "Friday" },
  { code: "SA", label: "Saturday" },
  { code: "SU", label: "Sunday" },
];

const STARTER_TEMPLATES: StarterTemplate[] = [
  {
    id: "daily-pr-review",
    label: "Daily PR & diff review",
    name: "Daily PR & diff review",
    prompt: "Review recent commits and open pull requests in this repository. Summarize risky changes, missing tests, and suggested follow-ups.",
    apply: (_isGit, current) => ({
      issueTrigger: null,
      eventTrigger: null,
      schedule: { ...current.schedule, kind: "preset", preset: "weekdays", hour: 9, minute: 0, weekdays: ["MO", "TU", "WE", "TH", "FR"], cron: undefined },
    }),
  },
  {
    id: "weekly-deps",
    label: "Weekly dependency digest",
    name: "Weekly dependency digest",
    prompt: "Inspect outdated dependencies and security advisories. Group updates by risk level and list any breaking changelog items.",
    apply: (_isGit, current) => ({
      issueTrigger: null,
      eventTrigger: null,
      schedule: { ...current.schedule, kind: "preset", preset: "weekly", hour: 9, minute: 0, weekdays: ["MO"], cron: undefined },
    }),
  },
  {
    id: "ci-triage",
    label: "CI failure triage",
    name: "CI failure triage",
    prompt: "Investigate why checks failed on pull request #{{number}} ({{title}}). Identify the root cause and suggest or prepare a minimal fix.",
    apply: (isGit, current) => (isGit
      ? {
          workspace: "newWorktree",
          sessionId: null,
          reuseSession: false,
          issueTrigger: null,
          eventTrigger: {
            ...defaultPullRequestTrigger(),
            source: { kind: "githubPullRequest", repo: "", events: ["checkFailed"], base: null, author: null, labels: [], draft: null, fromForks: false },
          },
        }
      : {
          issueTrigger: null,
          eventTrigger: null,
          schedule: { ...current.schedule, kind: "preset", preset: "daily", hour: 9, minute: 0, weekdays: [], cron: undefined },
        }),
  },
  {
    id: "issue-worker",
    label: "Issue worker",
    name: "GitHub issue worker",
    prompt: "Work on GitHub issue #{{number}}: {{title}}\n\n{{body}}\n\nImplement the requested change, add tests, and summarize what changed.",
    apply: (isGit, current) => (isGit
      ? {
          workspace: "newWorktree",
          sessionId: null,
          reuseSession: false,
          issueTrigger: defaultIssueTrigger(),
          eventTrigger: null,
        }
      : {
          issueTrigger: null,
          eventTrigger: null,
          schedule: { ...current.schedule, kind: "preset", preset: "weekdays", hour: 9, minute: 0, weekdays: ["MO", "TU", "WE", "TH", "FR"], cron: undefined },
        }),
  },
];

function RequiredPill({ testId }: { testId?: string }) {
  return (
    <span data-testid={testId}><StateWord tone="attention">Required</StateWord></span>
  );
}

function defaultIssueTrigger(repo = "", query = "label:raccoon state:open"): AutomationIssueTrigger {
  return {
    provider: "github",
    repo,
    query,
    pollIntervalMinutes: 5,
    maxRunsPerTick: 3,
    runOnExisting: false,
    report: {
      comment: true,
      addLabels: ["raccoon-done"],
      removeLabels: ["raccoon"],
      openPr: false,
      onFailure: { comment: true, addLabels: ["raccoon-failed"] },
    },
  };
}

/**
 * The editor's starting state. An existing automation is copied field for
 * field, so a saved permission mode survives every edit untouched. A new one
 * starts in DEFAULT_AUTOMATION_MODE whichever entry point opened the editor;
 * the interactive-session preference is deliberately not consulted.
 */
function initialInput(
  automation: Automation | null,
  projectPath: string,
  harness: string,
  model: string,
  prefill?: AutomationEditorPrefill,
  duplicateFrom?: Automation | null,
  draft?: AutomationDraft | null,
): AutomationInput {
  const source = automation ?? duplicateFrom ?? null;
  if (source) {
    return {
      name: automation ? source.name : `${source.name} copy`,
      enabled: source.enabled,
      projectPath: source.projectPath,
      harness: source.harness,
      model: source.model,
      effort: source.effort ?? null,
      mode: source.mode,
      prompt: source.prompt,
      workspace: source.workspace,
      sessionId: source.sessionId ?? null,
      reuseSession: source.reuseSession,
      archiveOnComplete: source.archiveOnComplete,
      keepLatestRunVisible: source.keepLatestRunVisible,
      baseRef: source.baseRef ?? null,
      schedule: source.schedule,
      precheck: source.precheck ?? null,
      missedRunGraceMinutes: source.missedRunGraceMinutes,
      runTimeoutMinutes: source.runTimeoutMinutes ?? null,
      issueTrigger: source.issueTrigger ?? null,
      eventTrigger: source.eventTrigger ?? null,
      tickets: source.tickets ?? null,
      // One saved without the switches runs without Autopilot, so they are shown off, not at what a new one starts with.
      pipeline: source.pipeline ?? { autoMerge: false, resolveConflicts: false },
    };
  }
  if (prefill?.input) return prefill.input;
  if (draft) {
    return {
      ...draft.input,
      projectPath: draft.input.projectPath || projectPath,
      harness: draft.input.harness || harness,
      model: draft.input.model || model,
    };
  }
  // A sentence says what and when; only an issue list brings a repository and a search with it.
  const said = prefill?.said;
  const fromIssues = prefill && !said;
  return {
    name: said ? said.name : fromIssues ? `Automate ${prefill.label ?? "GitHub issues"}` : "",
    enabled: true,
    projectPath: prefill?.projectPath || projectPath,
    harness,
    model,
    effort: null,
    mode: DEFAULT_AUTOMATION_MODE,
    prompt: said ? said.task : fromIssues
      ? "Work on GitHub issue #{{number}}: {{title}}\n\n{{body}}\n\nLabels: {{labels}}\nIssue: {{url}}\n\nImplement the requested change and summarise what changed."
      : "",
    workspace: "newWorktree",
    sessionId: null,
    reuseSession: false,
    // New automations tidy up after themselves; saved ones keep what they have.
    archiveOnComplete: true,
    keepLatestRunVisible: false,
    baseRef: null,
    schedule: {
      kind: "preset",
      preset: "daily",
      hour: 9,
      minute: 0,
      weekdays: [],
      ...said?.schedule,
      timezone: localTimezone(),
      dtstart: new Date().toISOString(),
    },
    precheck: null,
    missedRunGraceMinutes: 60,
    runTimeoutMinutes: null,
    issueTrigger: fromIssues ? defaultIssueTrigger(prefill.repo, prefill.query) : null,
    eventTrigger: null,
  };
}

export function AutomationEditor({
  open,
  automation,
  duplicateFrom = null,
  draft = null,
  prefill,
  presentation = "modal",
  onOpenChange,
  onSaved,
  onDraftSaved,
  onDraftDeleted,
  backLabel = "Automations",
  cloudPlaces = [],
}: {
  open: boolean;
  automation: Automation | null;
  duplicateFrom?: Automation | null;
  draft?: AutomationDraft | null;
  prefill?: AutomationEditorPrefill;
  /** "inline" renders a calm full-pane canvas inside AutomationsView; "modal" preserves Dialog framing (e.g. from IssuesView). */
  presentation?: "inline" | "modal";
  onOpenChange: (open: boolean) => void;
  onSaved: (automation: Automation) => void;
  onDraftSaved?: (draft: AutomationDraft) => void;
  onDraftDeleted?: (draftId: string) => void;
  backLabel?: string;
  /** The cloud, where the page offers it: each opens the cloud's own editor instead of this one. */
  cloudPlaces?: { id: string; name: string; open: () => void }[];
}) {
  // Where it runs. A saved one stays where it is.
  const [placeId, setPlaceId] = useState(() => placeIdOf((automation ?? duplicateFrom)?.projectPath ?? draft?.input.projectPath ?? prefill?.projectPath));
  const place = useAutomationPlace(placeId);
  const places = useAutomationPlaces();
  const here = placeId === HERE;
  const prefs = usePrefs();
  const formId = useId();
  const promptId = useId();
  const firstProject = place.projects.find((project) => project.path === prefs.lastProject) ?? place.projects[0] ?? null;
  const launch = launchDefaults(prefs);
  const firstHarness = place.harnesses.find((harness) => harness.id === launch.harness && harness.available) ?? place.harnesses.find((harness) => harness.available) ?? null;
  const allModels = useModels();
  const preferredModel = firstHarness ? defaultLaunchForAgent(firstHarness.id, prefs).model : "";
  const defaultModel = firstHarness
    ? (allModels.find((model) => model.harness === firstHarness.id && model.id === preferredModel)?.id ?? allModels.find((model) => model.harness === firstHarness.id && model.isDefault)?.id ?? "")
    : "";
  const [input, setInput] = useState(() => initialInput(automation, firstProject?.path ?? "", firstHarness?.id ?? "", defaultModel, prefill, duplicateFrom, draft));
  const [cadenceMode, setCadenceMode] = useState<CadenceChoice>(() => initialCadenceFor(input.schedule));
  const [onceDate, setOnceDate] = useState(() => initialOnceParts(input.schedule).date);
  const [onceTime, setOnceTime] = useState(() => initialOnceParts(input.schedule).time);
  const [timeoutText, setTimeoutText] = useState(() => (input.runTimeoutMinutes != null ? String(input.runTimeoutMinutes) : ""));
  const [moreOpen, setMoreOpen] = useState(() => Boolean((automation ?? duplicateFrom ?? draft?.input)?.precheck || (automation ?? duplicateFrom ?? draft?.input)?.baseRef || ((automation ?? duplicateFrom ?? draft?.input)?.missedRunGraceMinutes ?? 60) !== 60 || (automation ?? duplicateFrom ?? draft?.input)?.runTimeoutMinutes != null));
  const [startsText, setStartsText] = useState(() => toLocalDateTimeValue(input.schedule.dtstart));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<Issue[]>([]);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const baselineRef = useRef<string>(JSON.stringify(input));
  const userEditedRef = useRef(false);
  const nameEditedRef = useRef(false);
  const confirmingCloseRef = useRef(false);
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  const textProps = usePromptTextProps();
  const timezones = useMemo(() => supportedTimezones(), []);

  useEffect(() => {
    if (open) {
      setPlaceId(placeIdOf((automation ?? duplicateFrom)?.projectPath ?? draft?.input.projectPath ?? prefill?.projectPath));
      const fresh = initialInput(automation, firstProject?.path ?? "", firstHarness?.id ?? "", defaultModel, prefill, duplicateFrom, draft);
      const parts = initialOnceParts(fresh.schedule);
      setInput(fresh);
      setCadenceMode(initialCadenceFor(fresh.schedule));
      setOnceDate(parts.date);
      setOnceTime(parts.time);
      setTimeoutText(fresh.runTimeoutMinutes != null ? String(fresh.runTimeoutMinutes) : "");
      setStartsText(toLocalDateTimeValue(fresh.schedule.dtstart));
      setMoreOpen(Boolean(fresh.precheck || fresh.baseRef || fresh.missedRunGraceMinutes !== 60 || fresh.runTimeoutMinutes != null));
      baselineRef.current = JSON.stringify(fresh);
      userEditedRef.current = false;
      nameEditedRef.current = false;
      setTouched({});
      setError(null);
    }
    // Refreshing the model catalog must not reset an in-progress edit.
  }, [open, automation, duplicateFrom, draft, prefill]);

  useEffect(() => {
    // Projects may arrive after the editor opens (e.g., before session boot completes).
    // Seed only an empty new selection, without discarding other draft fields.
    if (!open || automation || duplicateFrom || !firstProject || input.projectPath) return;
    setInput((current) => {
      if (current.projectPath) return current;
      const seeded = { ...current, projectPath: firstProject.path };
      if (!userEditedRef.current) baselineRef.current = JSON.stringify(seeded);
      return seeded;
    });
  }, [open, automation, duplicateFrom, input.projectPath, firstProject?.path]);

  useEffect(() => {
    // Agent discovery and the catalog may arrive after the editor opens.
    // Seed only empty new selections, without discarding other draft fields.
    if (!open || automation || duplicateFrom || !firstHarness) return;
    if (!input.harness) {
      setInput((current) => {
        if (current.harness) return current;
        const seeded = { ...current, harness: firstHarness.id, model: defaultModel };
        if (!userEditedRef.current) baselineRef.current = JSON.stringify(seeded);
        return seeded;
      });
    } else if (!input.model && input.harness === firstHarness.id && defaultModel) {
      setInput((current) => {
        const seeded = { ...current, model: defaultModel };
        if (!userEditedRef.current) baselineRef.current = JSON.stringify(seeded);
        return seeded;
      });
    }
  }, [open, automation, duplicateFrom, input.model, input.harness, firstHarness?.id, defaultModel]);

  const sessions = useMemo(
    () => place.sessions.filter((session) => session.projectPath === input.projectPath),
    [place.sessions, input.projectPath],
  );
  const isGit = !place.projects.find((project) => project.path === input.projectPath)?.folder;
  useEffect(() => {
    if (!isGit && (input.workspace !== "session" || input.issueTrigger || input.eventTrigger || input.tickets)) {
      setInput((current) => {
        const next = { ...current, workspace: "session" as const, sessionId: null, issueTrigger: null, eventTrigger: null, tickets: null, reuseSession: false };
        if (!userEditedRef.current) baselineRef.current = JSON.stringify(next);
        return next;
      });
    }
  }, [isGit, input.workspace, input.issueTrigger, input.eventTrigger, input.tickets]);

  const polled = !!input.issueTrigger || !!input.eventTrigger;
  const triggerKind: TriggerKind =
    input.issueTrigger || input.eventTrigger?.source.kind === "githubIssue" || input.eventTrigger?.source.kind === "jiraIssue"
      ? "issues"
      : input.eventTrigger?.source.kind === "linearIssue"
        ? "linear"
        : input.eventTrigger
          ? "pullRequests"
          : "schedule";
  const patch = (next: Partial<AutomationInput>) => {
    userEditedRef.current = true;
    setInput((current) => ({ ...current, ...next }));
  };
  const markTouched = (field: string) => setTouched((current) => (current[field] ? current : { ...current, [field]: true }));

  const pipelineProject = place.projects.find((project) => project.path === input.projectPath);
  // Nothing is shown or saved as merging by itself before the machine has said how its project is set.
  const autopilotUnread = !here && !!pipelineProject && !pipelineProject.folder && !pipelineProject.issuePipeline;
  const [autopilotOpen, setAutopilotOpen] = useState(false);
  const defaults = pipelineSettings(pipelineProject);
  const ticketSource = input.issueTrigger ? "githubIssue" : input.eventTrigger?.source.kind;
  // Autopilot carries a GitHub or a Linear issue; a Jira one has no run to start.
  // A GitHub pull request trigger acts on an existing PR (often reviewing or merging it
  // in detached HEAD) rather than authoring a new PR, so Autopilot defaults off there.
  const ticket = ticketSource === "githubIssue" || ticketSource === "linearIssue";
  const pullRequestTrigger = ticketSource === "githubPullRequest";
  const pipelineChoice = usePipelineLaunch(
    input.projectPath,
    defaults,
    !isGit ? "Automation needs a Git branch." : ticketSource === "jiraIssue" ? "Autopilot does not carry Jira issues." : undefined,
    undefined,
    ticket ? "issue" : pullRequestTrigger ? "pullRequest" : "unattended",
  );
  // Saved while its project was in Trial: its runs still start in it, until a person says here that they merge.
  const savedInTrial = !!input.pipeline?.trial && !pipelineChoice.trial && !autopilotUnread;
  const chosen = input.pipeline && savedInTrial ? { ...input.pipeline, trial: false } : input.pipeline;
  const pipelineLaunch = {
    ...pipelineChoice,
    // Saved before its project went into Trial, an automation that merged now starts its runs in Trial.
    value: ticketSource === "jiraIssue" ? pipelineChoice.value : input.pipeline && pipelineChoice.trial ? { ...input.pipeline, trial: input.pipeline.trial ?? input.pipeline.autoMerge } : chosen ?? pipelineChoice.value,
    change: (value: Partial<import("@/lib/pipelineLaunch").PipelineLaunch>) => patch({ pipeline: { ...(chosen ?? pipelineChoice.value), ...value } }),
  };
  // One that opens tickets changes no code, so Autopilot has nothing to carry on (`automations/upkeep.rs`).
  const launchValue = input.tickets ? { autoMerge: false, resolveConflicts: false } : pipelineLaunch.value;
  const selection = useSessionAgent(place.harnesses, here, place.client, {
    value: { harness: input.harness, model: input.model, effort: input.effort ?? null, permissionMode: input.mode },
    onChange: (next) => patch({ harness: next.harness, model: next.model, effort: next.effort, mode: next.permissionMode }),
    preserveUnavailableModel: true,
    allowDefaultEffort: true,
    bypassWarning: true,
  });
  const readiness = useAutomationReadiness({ ...input, pipeline: launchValue }, open && !place.unavailable);
  // One that is on already is not switched off by what is missing now.
  const held = readiness.held && !automation?.enabled;
  const enabled = input.enabled && !held;
  /** Another computer has other projects, sessions and agents: they are chosen anew there. */
  const setPlace = (id: string) => {
    const cloud = cloudPlaces.find((each) => each.id === id);
    if (cloud) {
      void leave(cloud.open);
      return;
    }
    if (id === placeId) return;
    setPlaceId(id);
    // Linear and Jira are read with this computer's own keys.
    const elsewhere = id !== HERE && (input.eventTrigger?.source.kind === "linearIssue" || input.eventTrigger?.source.kind === "jiraIssue");
    patch({ projectPath: "", sessionId: null, harness: "", model: "", effort: null, ...(input.tickets ? { tickets: { ...input.tickets, repo: "" } } : {}), ...(input.issueTrigger ? { issueTrigger: { ...input.issueTrigger, repo: "" } } : {}), ...(elsewhere ? { eventTrigger: null } : {}) });
  };
  const patchSchedule = (next: Partial<AutomationSchedule>) => {
    userEditedRef.current = true;
    setInput((current) => ({ ...current, schedule: { ...current.schedule, ...next } }));
  };
  const patchIssueTrigger = (next: Partial<AutomationIssueTrigger>, fromUser = true) => {
    if (fromUser) userEditedRef.current = true;
    setInput((current) => {
      const updated = { ...current, issueTrigger: { ...(current.issueTrigger ?? defaultIssueTrigger()), ...next } };
      if (!fromUser && !userEditedRef.current) baselineRef.current = JSON.stringify(updated);
      return updated;
    });
  };
  const patchIssueReport = (next: Partial<AutomationIssueReport>) => {
    userEditedRef.current = true;
    setInput((current) => {
      const issueTrigger = current.issueTrigger ?? defaultIssueTrigger();
      return { ...current, issueTrigger: { ...issueTrigger, report: { ...issueTrigger.report, ...next } } };
    });
  };

  useEffect(() => {
    if (!open || !here || !input.issueTrigger || input.issueTrigger.repo || !input.projectPath) return;
    let live = true;
    issuesApi.githubRepo(input.projectPath)
      .then((repo) => {
        if (live && repo) patchIssueTrigger({ repo }, false);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [open, here, input.projectPath, !!input.issueTrigger, input.issueTrigger?.repo]);

  // For the tickets a scheduled run may open.
  const [found, setFound] = useState<{ projectPath: string; repo: string | null } | null>(null);
  const foundRepo = found?.projectPath === input.projectPath ? found.repo : null;
  useEffect(() => {
    if (!open || !here || polled || !input.projectPath) return;
    let live = true;
    const { projectPath } = input;
    issuesApi.githubRepo(projectPath).then((repo) => live && setFound({ projectPath, repo }), () => {});
    return () => {
      live = false;
    };
  }, [open, here, polled, input.projectPath]);

  // A machine says itself which repository its project has.
  const repository = here ? null : (readiness.report?.repository ?? null);
  const pullRequestRepo = input.eventTrigger?.source.kind === "githubPullRequest" ? input.eventTrigger.source.repo : null;
  useEffect(() => {
    if (!open || !repository) return;
    if (input.issueTrigger && !input.issueTrigger.repo) patchIssueTrigger({ repo: repository }, false);
    if (pullRequestRepo === "") {
      setInput((current) => (current.eventTrigger?.source.kind === "githubPullRequest" ? { ...current, eventTrigger: { ...current.eventTrigger, source: { ...current.eventTrigger.source, repo: repository } } } : current));
    }
  }, [open, repository, !!input.issueTrigger, input.issueTrigger?.repo, pullRequestRepo]);

  // Tickets go where the project is, until somebody names another repository.
  const ticketsRepo = input.tickets?.repo;
  const ownRepo = repository ?? foundRepo;
  useEffect(() => {
    if (!open || ticketsRepo !== "" || !ownRepo) return;
    setInput((current) => (current.tickets && !current.tickets.repo ? { ...current, tickets: { ...current.tickets, repo: ownRepo } } : current));
  }, [open, ticketsRepo, ownRepo]);
  const known = useAutomationStore().automations;
  const ticketTaker = input.tickets ? takerOf(known.filter((each) => each.enabled && each.id !== automation?.id), input.tickets.repo, input.tickets.labels) : undefined;
  // A runtime from before this would leave them out, and look for nothing.
  const canOpenTickets = here || !!readiness.report?.tickets;

  useEffect(() => {
    const trigger = input.issueTrigger;
    if (!open || !here || !trigger || !input.projectPath || !trigger.repo.trim() || !trigger.query.trim()) {
      setPreview([]);
      setPreviewError(null);
      return;
    }
    let live = true;
    const timer = window.setTimeout(async () => {
      setPreviewing(true);
      setPreviewError(null);
      try {
        const issues = await automationsApi.issuePreview(input.projectPath, trigger.repo, trigger.query);
        if (live) setPreview(issues);
      } catch (cause) {
        if (live) {
          setPreview([]);
          setPreviewError(errorMessage(cause));
        }
      } finally {
        if (live) setPreviewing(false);
      }
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [open, here, input.projectPath, input.issueTrigger?.repo, input.issueTrigger?.query]);

  // Switching trigger only touches trigger-shaped fields. The permission mode
  // is the reader's choice and is never reset here.
  const setTriggerKind = (kind: TriggerKind) => {
    if (kind === triggerKind) return;
    const polledRun = { workspace: "newWorktree" as const, sessionId: null, reuseSession: false, tickets: null };
    if (kind === "schedule") patch({ issueTrigger: null, eventTrigger: null });
    else if (kind === "issues") patch({ ...polledRun, issueTrigger: defaultIssueTrigger(), eventTrigger: null });
    else if (kind === "linear") patch({ ...polledRun, issueTrigger: null, eventTrigger: defaultLinearTrigger() });
    else patch({ ...polledRun, issueTrigger: null, eventTrigger: defaultPullRequestTrigger() });
  };

  const cadenceChoice: CadenceChoice = cadenceMode;
  const setCadence = (choice: CadenceChoice) => {
    setCadenceMode(choice);
    if (choice === "once") {
      const existingMs = Date.parse(input.schedule.dtstart);
      const seedIso = Number.isFinite(existingMs) && existingMs > Date.now() ? input.schedule.dtstart : defaultOnceIso();
      const tz = isValidTimezone(input.schedule.timezone) ? input.schedule.timezone : "UTC";
      const parts = zonedWallParts(seedIso, tz) ?? initialOnceParts({ ...input.schedule, dtstart: seedIso });
      setOnceDate(parts.date);
      setOnceTime(parts.time);
      setStartsText(toLocalDateTimeValue(seedIso));
      patchSchedule({ kind: "once", preset: undefined, cron: undefined, weekdays: [], dtstart: seedIso });
      return;
    }
    if (choice === "interval") {
      const existing = parseIntervalCron(input.schedule.cron);
      const nextCron = existing ? cronForInterval(existing) : cronForInterval({ unit: "minutes", every: 15 });
      patchSchedule({ kind: "cron", preset: undefined, cron: nextCron });
      return;
    }
    if (choice === "cron") {
      patchSchedule({ kind: "cron", preset: undefined, cron: input.schedule.cron ?? "*/5 * * * *" });
      return;
    }
    const weekdays = choice === "weekdays" ? ["MO", "TU", "WE", "TH", "FR"] : choice === "weekly" ? [input.schedule.weekdays[0] ?? "MO"] : [];
    patchSchedule({ kind: "preset", preset: choice, weekdays, cron: undefined });
  };
  const currentInterval = parseIntervalCron(input.schedule.cron) ?? { unit: "minutes" as const, every: 15 };
  const currentIntervalKey = `${currentInterval.every}${currentInterval.unit === "minutes" ? "m" : "h"}`;

  const workspaceModeChoice: WorkspaceModeChoice = input.workspace === "newWorktree"
    ? "newWorktree"
    : input.reuseSession
      ? "session-reuse"
      : "session-new";

  const setWorkspaceMode = (choice: WorkspaceModeChoice) => {
    if (choice === "newWorktree") {
      patch({ workspace: "newWorktree", sessionId: null, reuseSession: false });
      return;
    }
    patch({
      workspace: "session",
      sessionId: input.sessionId ?? sessions[0]?.id ?? null,
      reuseSession: choice === "session-reuse",
    });
  };

  const insertPromptToken = (token: string) => {
    const node = promptRef.current;
    if (!node) {
      patch({ prompt: input.prompt ? `${input.prompt} ${token}` : token });
      return;
    }
    const start = node.selectionStart ?? input.prompt.length;
    const end = node.selectionEnd ?? input.prompt.length;
    const nextPrompt = `${input.prompt.slice(0, start)}${token}${input.prompt.slice(end)}`;
    patch({ prompt: nextPrompt });
    requestAnimationFrame(() => {
      node.focus();
      const caret = start + token.length;
      node.setSelectionRange(caret, caret);
    });
  };

  const cronValid = polled || input.schedule.kind !== "cron" || isValidFiveFieldCron(input.schedule.cron);
  const cronWeekdays = input.schedule.kind === "cron" ? describeCronWeekdays(input.schedule.cron) : null;
  const timezoneValid = polled || isValidTimezone(input.schedule.timezone);
  const onceDateValid = polled || cadenceChoice !== "once" || isValidOnceDate(onceDate);
  const dtstartValid = polled || Number.isFinite(new Date(input.schedule.dtstart).getTime());
  // On, a one-time run at a time already gone could never run: the backend refuses it too.
  const oncePast = !polled && cadenceChoice === "once" && onceDateValid && dtstartValid && input.enabled
    && new Date(input.schedule.dtstart).getTime() <= Date.now();
  const timeoutTrimmed = timeoutText.trim();
  const timeoutValid = timeoutTrimmed === ""
    || (/^\d+$/.test(timeoutTrimmed) && input.runTimeoutMinutes != null && input.runTimeoutMinutes >= 1 && input.runTimeoutMinutes <= 1440);

  const validationIssues = useMemo(() => {
    const issues: string[] = [];
    if (place.unavailable) issues.push(place.unavailable);
    if (!input.name.trim()) issues.push("Enter a name");
    if (!input.prompt.trim()) issues.push("Enter instructions");
    if (!input.projectPath) issues.push("Choose a project");
    if (autopilotUnread) issues.push(`${place.name} has not said yet how Autopilot treats this project`);
    if (!input.harness || selection.harness?.id !== input.harness) issues.push("Choose an available agent");
    if (selection.unavailableModel) issues.push("Pick an available model");
    if (!polled && input.workspace === "session" && !input.sessionId) issues.push("Choose a session");
    if (!precheckReady(input.precheck)) issues.push("Enter a first-check command");
    if (!polled && !cronValid) issues.push("Enter a valid 5-field cron expression");
    if (!polled && !timezoneValid) issues.push("Enter a valid IANA timezone");
    if (!polled && !onceDateValid) issues.push("Enter a valid run date (YYYY-MM-DD)");
    if (!polled && !dtstartValid) issues.push("Choose a valid start time");
    if (oncePast) issues.push("Pick a run time in the future");
    if (!timeoutValid) issues.push("Run timeout must be between 1 and 1440 minutes");
    if (input.issueTrigger) {
      if (!isValidGithubRepo(input.issueTrigger.repo)) issues.push("Enter repository as owner/name");
      if (!input.issueTrigger.query.trim()) issues.push("Enter an issue search query");
      if (!runsPerDayValid(input.issueTrigger.maxRunsPerDay)) issues.push("Fix the daily run limit");
    }
    if (input.tickets && !canOpenTickets && readiness.report) issues.push(`${place.name} needs an update before it can open tickets`);
    if (input.tickets) {
      if (!isValidGithubRepo(input.tickets.repo)) issues.push("Enter the tickets' repository as owner/name");
      const wrong = input.tickets.labels.length ? input.tickets.labels.map((label) => labelProblem(label)).find(Boolean) : "Give the tickets a label";
      if (wrong) issues.push(wrong);
    }
    if (input.eventTrigger && !eventTriggerReady(input.eventTrigger)) {
      const kind = input.eventTrigger.source.kind;
      issues.push(
        kind === "linearIssue"
          ? "Choose a Linear team"
          : kind === "jiraIssue"
            ? "Enter a valid Jira project key (for example ENG)"
            : kind === "githubIssue"
              ? "Enter repository as owner/name"
              : "Enter a repository and select at least one PR event",
      );
    }
    return issues;
  }, [input, place.unavailable, place.name, autopilotUnread, selection.harness?.id, selection.unavailableModel, polled, cronValid, timezoneValid, onceDateValid, dtstartValid, oncePast, timeoutValid, canOpenTickets, readiness.report]);

  const canSave = validationIssues.length === 0;
  const isDirty = userEditedRef.current && JSON.stringify(input) !== baselineRef.current;

  const saveDraft = () => {
    if (saving || automation) return;
    const current = { ...input, pipeline: launchValue, model: selection.modelId, effort: selection.effort };
    const savedDraft = saveAutomationDraft(current, draft?.id ?? null);
    userEditedRef.current = false;
    baselineRef.current = JSON.stringify(input);
    onDraftSaved?.(savedDraft);
    onOpenChange(false);
  };

  const requestClose = () => leave();

  /** Close the editor, asking first about changes nobody saved; `then` runs once it is closed. */
  const leave = async (then?: () => void) => {
    const close = () => {
      onOpenChange(false);
      then?.();
    };
    if (saving) return;
    if (!isDirty) {
      close();
      return;
    }
    if (confirmingCloseRef.current) return;
    confirmingCloseRef.current = true;
    try {
      if (!automation) {
        const answer = await chooseInApp({
          title: "Save changes as a draft?",
          body: "Your edits to this automation have not been saved yet.",
          cancel: "Keep editing",
          alternative: "Save as draft",
          action: "Discard",
          destructive: true,
        });
        if (answer === "alternative") {
          saveDraft();
          then?.();
        } else if (answer === "action") {
          close();
        }
      } else {
        const discard = await confirmInApp({
          title: "Discard unsaved changes?",
          body: "Your edits to this automation have not been saved yet.",
          cancel: "Keep editing",
          action: "Discard",
          destructive: true,
        });
        if (discard) close();
      }
    } finally {
      confirmingCloseRef.current = false;
    }
  };

  // Inline presentation handles Escape directly when no menu/listbox/dialog/popover is active.
  useEffect(() => {
    if (!open || presentation !== "inline") return;
    let overlayOpenOnCapture = false;
    const onWindowKeyDownCapture = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        overlayOpenOnCapture = overlayOrPopoverOpen();
      }
    };
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented || overlayOpenOnCapture) {
        overlayOpenOnCapture = false;
        return;
      }
      if (overlayOrPopoverOpen()) return;
      event.preventDefault();
      void requestClose();
    };
    window.addEventListener("keydown", onWindowKeyDownCapture, true);
    window.addEventListener("keydown", onWindowKeyDown);
    return () => {
      window.removeEventListener("keydown", onWindowKeyDownCapture, true);
      window.removeEventListener("keydown", onWindowKeyDown);
    };
  }, [open, presentation, isDirty, saving]);

  const save = async () => {
    if (!canSave || saving) return;
    setSaving(true);
    setError(null);
    try {
      // Pressed before the computer has said what it has: the answer decides, not a guess.
      if (enabled && !automation?.enabled && readiness.waiting() && await readiness.settled()) {
        setError(`${place.name} is not ready for this yet. See what is missing below, or save it switched off.`);
        return;
      }
      const validated = { ...input, enabled, pipeline: launchValue, model: selection.modelId, effort: selection.effort };
      const saved = automation ? await updateAutomation(automation.id, validated, ...(automation.machine ? [automation.machine.revision] : [])) : await createAutomation(validated);
      if (!automation && draft) {
        deleteAutomationDraft(draft.id);
        onDraftDeleted?.(draft.id);
      }
      userEditedRef.current = false;
      baselineRef.current = JSON.stringify(input);
      onSaved(saved);
      onOpenChange(false);
    } catch (cause) {
      const message = saveProblem(cause);
      setError(message);
      showError(automation ? "Save automation" : "Create automation", message);
    } finally {
      setSaving(false);
    }
  };

  // A menu closed with the mouse leaves the focus on the page itself, where the form below hears no key.
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    if (!open || presentation !== "inline") return;
    const onPageKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
      if (event.defaultPrevented || event.target !== document.body || overlayOrPopoverOpen()) return;
      event.preventDefault();
      void saveRef.current();
    };
    window.addEventListener("keydown", onPageKeyDown);
    return () => window.removeEventListener("keydown", onPageKeyDown);
  }, [open, presentation]);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    void save();
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (canSave && !saving) void save();
    }
  };

  const triggerOptions: { value: TriggerKind; label: string }[] = isGit
    ? [
        { value: "schedule", label: "Scheduled" },
        { value: "issues", label: "GitHub issues" },
        // A machine has no Linear key of this computer's.
        ...(here ? [{ value: "linear" as const, label: "Linear issue" }] : []),
        { value: "pullRequests", label: "GitHub pull request" },
      ]
    : [{ value: "schedule", label: "Scheduled" }];

  const workspaceOptions = isGit
    ? [
        { value: "newWorktree", label: "New worktree each run" },
        { value: "session-reuse", label: "Same conversation each run" },
        { value: "session-new", label: "Existing session (new thread)" },
      ]
    : [
        { value: "session-reuse", label: "Same conversation each run" },
        { value: "session-new", label: "Existing session (new thread)" },
      ];

  const projectOptions = place.projects.length > 0
    ? [...(input.projectPath ? [] : [{ value: "", label: "Choose a project" }]), ...place.projects.map((project) => ({ value: project.path, label: project.name }))]
    : [{ value: "", label: "No projects" }];
  const placeOptions = [
    ...places.map((each) => ({ value: each.id, label: each.name, note: each.note ?? undefined, title: each.unavailable ?? undefined, disabled: !!each.unavailable && each.id !== placeId })),
    ...(automation ? [] : cloudPlaces.map((each) => ({ value: each.id, label: each.name }))),
  ];

  const pollMinutes = (input.eventTrigger ?? input.issueTrigger)?.pollIntervalMinutes ?? 5;
  const schedulePreview = !polled && cronValid ? describeSchedule(input.schedule) : null;
  const timeValue = `${String(input.schedule.hour ?? 9).padStart(2, "0")}:${String(input.schedule.minute ?? 0).padStart(2, "0")}`;
  const submitLabel = automation
    ? (presentation === "modal" ? "Save changes" : "Save")
    : (presentation === "modal" ? "Create automation" : "Create");

  if (!open) return null;

  const canvasBody = (
    <div className={cn("mx-auto w-full", presentation === "inline" ? "max-w-4xl px-4 @min-[640px]/page:px-8" : "max-w-3xl")}>
      {/* Row 1: Borderless large inline Title + amber Required pill + Cancel/Create actions */}
      <div className="flex min-h-9 flex-wrap items-center justify-between gap-3">
        <div className="flex min-h-9 min-w-[min(100%,14rem)] flex-1 flex-wrap items-center gap-2.5">
          <input
            autoFocus
            aria-label="Name"
            value={input.name}
            aria-invalid={(touched.name && !input.name.trim()) || undefined}
            onBlur={() => {
              if (nameEditedRef.current) markTouched("name");
            }}
            onChange={(event) => {
              nameEditedRef.current = true;
              patch({ name: event.target.value });
            }}
            placeholder="Untitled"
            className={cn(
              "bg-transparent text-title text-foreground placeholder:text-placeholder outline-none",
              input.name.trim() ? "min-w-0 flex-1" : "w-24 shrink-0",
            )}
          />
          {!input.name.trim() && <RequiredPill testId="name-required-pill" />}
          {isDirty && (
            <span className="shrink-0 text-support text-faint">Not saved yet</span>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button type="button" variant="secondary" size="default" onClick={() => void requestClose()}>
            Cancel
          </Button>
          {!automation && (
            <Button
              type="button"
              variant="ghost"
              size="default"
             
              disabled={saving}
              data-testid="automation-save-draft"
              onClick={saveDraft}
            >
              Save draft
            </Button>
          )}
          <Button type="submit" variant="accent" size="default" disabled={!canSave || saving}>
            {saving ? <><ProcessingMark tone="current" decorative className="size-3.5" /> Saving…</> : submitLabel}
          </Button>
        </div>
      </div>

      {error && (
        <div role="alert" data-testid="automation-editor-error" data-tone="failed" className="tx-notice mt-3 flex items-start gap-2 rounded-xl px-3.5 py-2.5 text-body text-destructive">
          <CircleAlert className="mt-0.5 size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{error}</span>
        </div>
      )}

      {/* Section: Instructions */}
      <section className="mt-6" aria-label="Instructions">
        <div className="mb-2 flex min-h-5 flex-wrap items-center justify-between gap-2">
          <div className="flex min-h-5 items-center gap-2">
            <label htmlFor={promptId} className="text-body font-medium text-foreground">
              What it does
            </label>
            {!input.prompt.trim() && <RequiredPill testId="prompt-required-pill" />}
          </div>
          {triggerKind !== "schedule" && (
            <div className="flex flex-wrap items-center gap-1.5 text-support text-faint">
              <span>Insert:</span>
              {PROMPT_TOKENS[triggerKind].map((token) => (
                <button
                  key={token}
                  type="button"
                  onClick={() => insertPromptToken(token)}
                  className="tx-control tx-pressable rounded-[8px] px-2 py-0.5 font-mono text-code text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45"
                >
                  {token}
                </button>
              ))}
            </div>
          )}
        </div>
        <textarea
          id={promptId}
          ref={promptRef}
          aria-label="Instructions"
          {...textProps}
          value={input.prompt}
          aria-invalid={(touched.prompt && !input.prompt.trim()) || undefined}
          onBlur={() => markTouched("prompt")}
          onChange={(event) => patch({ prompt: event.target.value })}
          rows={6}
          placeholder="What should the agent do on each run? For example: summarize new bugs assigned to me and anything that changed overnight."
          className="tx-field block w-full min-w-0 resize-y rounded-2xl bg-transparent px-4 py-3 text-body leading-relaxed text-foreground outline-none placeholder:text-faint"
        />
        {touched.prompt && !input.prompt.trim() && (
          <span className="mt-1 block text-body text-destructive">Write what the agent should do.</span>
        )}
        {!automation && !duplicateFrom && !prefill && !input.prompt.trim() && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5" data-testid="automation-starter-templates">
            <span className="text-support text-muted-foreground">Start from</span>
            {STARTER_TEMPLATES.map((template) => (
              <Button
                key={template.id}
                variant="secondary"
                size="xs"
                onClick={() => {
                  const applied = template.apply(isGit, input);
                  patch({ name: template.name, prompt: template.prompt, ...applied });
                  if (applied.schedule) setCadenceMode(initialCadenceFor(applied.schedule));
                }}
              >
                {template.label}
              </Button>
            ))}
          </div>
        )}
      </section>

      {/* Section: Trigger card */}
      <section className="mt-7" aria-label="Trigger">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h2 className="text-body font-medium text-foreground">When it starts</h2>
          {schedulePreview && <span className="text-support text-muted-foreground">{schedulePreview}</span>}
        </div>
        <div className="flex flex-col gap-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <OnyxSelect
              aria-label="Automation trigger"
              variant="pill"
              leadingIcon={<Clock3 />}
              value={triggerKind}
              onValueChange={(next) => setTriggerKind(next as TriggerKind)}
              options={triggerOptions}
            />
          </div>

          {input.eventTrigger ? (
            <div className="automation-editor-grid grid gap-x-4 gap-y-3.5">
              <AutomationSourceFields projectPath={input.projectPath} elsewhere={here ? undefined : place.name} trigger={input.eventTrigger} onChange={(eventTrigger) => patch({ eventTrigger })} />
            </div>
          ) : input.issueTrigger ? (
            <div className="automation-editor-grid grid gap-x-4 gap-y-3.5">
              <div className="flex min-w-0 flex-col gap-1">
                <label className={AUTOMATION_LABEL}>
                  Repository
                  <input
                    value={input.issueTrigger.repo}
                    aria-invalid={!isValidGithubRepo(input.issueTrigger.repo) || undefined}
                    onChange={(event) => patchIssueTrigger({ repo: event.target.value })}
                    className={`${AUTOMATION_INPUT} font-mono`}
                    placeholder="owner/repo"
                  />
                </label>
                {input.issueTrigger.repo.trim().length > 0 && !isValidGithubRepo(input.issueTrigger.repo) && (
                  <span className="text-body font-normal text-destructive">Enter repository as owner/name.</span>
                )}
              </div>
              <label className={AUTOMATION_LABEL}>
                Search query
                <input
                  value={input.issueTrigger.query}
                  aria-invalid={!input.issueTrigger.query.trim() || undefined}
                  onChange={(event) => patchIssueTrigger({ query: event.target.value })}
                  className={`${AUTOMATION_INPUT} font-mono`}
                  placeholder="label:raccoon state:open"
                />
              </label>
              <label className={AUTOMATION_LABEL}>
                Check every (minutes)
                <BoundedNumberInput
                  min={1}
                  value={input.issueTrigger.pollIntervalMinutes}
                  onChange={(pollIntervalMinutes) => patchIssueTrigger({ pollIntervalMinutes })}
                />
              </label>
              <label className={AUTOMATION_LABEL}>
                New runs per tick
                <BoundedNumberInput
                  min={1}
                  max={50}
                  value={input.issueTrigger.maxRunsPerTick}
                  onChange={(maxRunsPerTick) => patchIssueTrigger({ maxRunsPerTick })}
                />
              </label>
              <RunsPerDayField value={input.issueTrigger.maxRunsPerDay} onChange={(maxRunsPerDay) => patchIssueTrigger({ maxRunsPerDay })} />
              <div className={AUTOMATION_WARNING_NOTE}>
                Issue titles and descriptions can be untrusted. Descriptions are quoted as context, not followed as instructions, and each run uses the Permissions mode chosen above.
                <div className="mt-1 font-medium text-foreground">Every matching issue starts without asking, whoever opened it. Match on a label only people you trust can add.</div>
              </div>
              <div className="col-span-2 max-w-xl py-1">
                <div className="flex items-center justify-between gap-2 px-1 pb-1.5 text-support text-muted-foreground">
                  <span className="inline-flex items-center gap-1.5 font-medium">
                    {previewing && <ProcessingMark tone="current" decorative className="size-3" />}
                    {!here ? `${place.name} looks for them itself; they are not listed here.` : previewing ? "Checking matches…" : `${preview.length} matching issue${preview.length === 1 ? "" : "s"}`}
                  </span>
                  {previewError && <span className="min-w-0 truncate text-destructive">{previewError}</span>}
                </div>
                {preview.length > 0 && (
                  <div className="max-h-40 overflow-y-auto scrollbar-thin">
                    {preview.map((issue) => <IssueListItem key={issue.nodeId ?? issue.id} issue={issue} />)}
                  </div>
                )}
              </div>
              <label className={AUTOMATION_TOGGLE_ROW}>
                <span className="min-w-0">
                  <span className="block font-medium text-foreground">Also run on the {here ? `${preview.length} issues` : "issues"} that match now</span>
                  <span className="text-faint">Off by default so enabling a broad query does not launch a backlog.</span>
                </span>
                <Switch checked={input.issueTrigger.runOnExisting} onCheckedChange={(runOnExisting) => patchIssueTrigger({ runOnExisting })} />
              </label>
              <div className={AUTOMATION_SECTION_TITLE}>Report back</div>
              <p className="col-span-2 text-support text-faint">
                {automates(pipelineLaunch.value) ? "Sent when Autopilot has merged the pull request, or when it was closed without a merge." : "Sent when the agent's first turn ends."} A ticket whose run failed starts again only once somebody changes it.
              </p>
              <Checkbox
                label="Comment with the final response"
                checked={input.issueTrigger.report.comment}
                onChange={(comment) => patchIssueReport({ comment })}
                className="text-foreground"
              >
                Comment with the final response
              </Checkbox>
              <Checkbox
                label="Open a PR when commits exist"
                checked={input.issueTrigger.report.openPr}
                onChange={(openPr) => patchIssueReport({ openPr })}
                className="text-foreground"
              >
                Open a PR when commits exist
              </Checkbox>
              <label className={AUTOMATION_LABEL}>
                Add labels
                <LabelListInput value={input.issueTrigger.report.addLabels} onChange={(addLabels) => patchIssueReport({ addLabels })} placeholder="raccoon-done" />
              </label>
              <label className={AUTOMATION_LABEL}>
                Remove labels
                <LabelListInput value={input.issueTrigger.report.removeLabels} onChange={(removeLabels) => patchIssueReport({ removeLabels })} placeholder="raccoon" />
              </label>
              <Checkbox
                label="Comment when a run fails"
                checked={input.issueTrigger.report.onFailure.comment}
                onChange={(comment) => patchIssueReport({ onFailure: { ...input.issueTrigger!.report.onFailure, comment } })}
                className="self-center text-foreground"
              >
                Comment when a run fails
              </Checkbox>
              <label className={AUTOMATION_LABEL}>
                Failure labels
                <LabelListInput value={input.issueTrigger.report.onFailure.addLabels} onChange={(addLabels) => patchIssueReport({ onFailure: { ...input.issueTrigger!.report.onFailure, addLabels } })} placeholder="raccoon-failed" />
              </label>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2 text-support text-muted-foreground">
                <OnyxSelect
                  aria-label="Repeats"
                  variant="pill"
                  value={cadenceChoice}
                  onValueChange={(next) => setCadence(next as CadenceChoice)}
                  options={[
                    { value: "daily", label: "Every day" },
                    { value: "weekdays", label: "Weekdays" },
                    { value: "weekly", label: "Every week" },
                    { value: "hourly", label: "Every hour" },
                    { value: "interval", label: "Every N min / hrs" },
                    { value: "once", label: "Once" },
                    { value: "cron", label: "Custom cron" },
                  ]}
                />
                {cadenceChoice === "once" && (
                  <>
                    <span>on</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      aria-label="Run date"
                      data-testid="automation-once-date"
                      value={onceDate}
                      maxLength={10}
                      aria-invalid={!onceDateValid || undefined}
                      onChange={(event) => {
                        const nextDate = event.target.value;
                        setOnceDate(nextDate);
                        const iso = utcIsoForZonedWallTime(nextDate, onceTime, input.schedule.timezone);
                        if (iso) {
                          patchSchedule({ dtstart: iso });
                          setStartsText(toLocalDateTimeValue(iso));
                        } else {
                          patchSchedule({ dtstart: "" });
                        }
                      }}
                      placeholder="YYYY-MM-DD"
                      className="tx-field h-8 w-28 rounded-[10px] bg-transparent px-3 font-mono text-code text-foreground outline-none placeholder:text-faint aria-[invalid=true]:ring-1 aria-[invalid=true]:ring-destructive/60"
                    />
                    <span>at</span>
                    <OnyxTimePicker
                      aria-label="Time"
                      variant="pill"
                      value={onceTime}
                      onChange={(nextTime) => {
                        setOnceTime(nextTime);
                        const iso = utcIsoForZonedWallTime(onceDate, nextTime, input.schedule.timezone);
                        if (iso) {
                          patchSchedule({ dtstart: iso });
                          setStartsText(toLocalDateTimeValue(iso));
                        }
                      }}
                    />
                  </>
                )}
                {cadenceChoice === "interval" && (
                  <>
                    <span>every</span>
                    <OnyxSelect
                      aria-label="Interval"
                      variant="pill"
                      value={INTERVAL_PRESETS.some((p) => p.value === currentIntervalKey) ? currentIntervalKey : "15m"}
                      onValueChange={(key) => {
                        const preset = INTERVAL_PRESETS.find((item) => item.value === key);
                        if (preset) patchSchedule({ kind: "cron", preset: undefined, cron: cronForInterval(preset.interval) });
                      }}
                      options={INTERVAL_PRESETS.map((preset) => ({ value: preset.value, label: preset.label }))}
                    />
                  </>
                )}
                {cadenceChoice === "weekly" && (
                  <>
                    <span>on</span>
                    <span role="group" aria-label="Days" className="inline-flex flex-wrap items-center gap-1">
                      {WEEK.map(({ code, label }) => {
                        const on = input.schedule.weekdays.includes(code);
                        return (
                          <Button
                            key={code}
                            variant={on ? "secondary" : "ghost"}
                            size="xs"
                            aria-label={label}
                            aria-pressed={on}
                            // One day is always left: a week without a day would never run.
                            onClick={() => {
                              const next = WEEK.map((day) => day.code).filter((day) => (day === code ? !on : input.schedule.weekdays.includes(day)));
                              if (next.length) patchSchedule({ weekdays: next });
                            }}
                          >
                            {label.slice(0, 3)}
                          </Button>
                        );
                      })}
                    </span>
                  </>
                )}
                {cadenceChoice === "hourly" && (
                  <>
                    <span>at minute</span>
                    <BoundedNumberInput
                      aria-label="Minute"
                      min={0}
                      max={59}
                      value={Number.isFinite(input.schedule.minute) ? (input.schedule.minute ?? 0) : 0}
                      onChange={(minute) => patchSchedule({ minute })}
                      className="h-8 w-20 rounded-xl text-body"
                    />
                  </>
                )}
                {(cadenceChoice === "daily" || cadenceChoice === "weekdays" || cadenceChoice === "weekly") && (
                  <>
                    <span>at</span>
                    <OnyxTimePicker
                      aria-label="Time"
                      variant="pill"
                      value={timeValue}
                      onChange={(next) => {
                        const parts = next.split(":").map(Number);
                        if (parts.length === 2 && Number.isFinite(parts[0]) && Number.isFinite(parts[1])) {
                          patchSchedule({ hour: Math.min(23, Math.max(0, parts[0])), minute: Math.min(59, Math.max(0, parts[1])) });
                        }
                      }}
                    />
                  </>
                )}
                <OnyxTimezonePicker
                  aria-label="Timezone"
                  variant="inline"
                  value={input.schedule.timezone}
                  zones={timezones}
                  aria-invalid={!timezoneValid || undefined}
                  onChange={(timezone) => {
                    if (cadenceChoice === "once") {
                      const iso = utcIsoForZonedWallTime(onceDate, onceTime, timezone);
                      patchSchedule({ timezone, ...(iso ? { dtstart: iso } : {}) });
                      if (iso) setStartsText(toLocalDateTimeValue(iso));
                    } else {
                      patchSchedule({ timezone });
                    }
                  }}
                />
              </div>
              {cadenceChoice === "once" && !onceDateValid && (
                <span className="text-body font-normal text-destructive">Enter a valid calendar date as YYYY-MM-DD (e.g. 2026-12-15).</span>
              )}
              {cadenceChoice === "once" && onceDateValid && oncePast && (
                <span className="text-body font-normal text-destructive" data-testid="automation-once-past">
                  This date and time have already passed. Pick a new one to run it again.
                </span>
              )}
              {cadenceChoice === "once" && onceDateValid && !oncePast && (
                <span className="text-support text-faint">Runs once at this time, then disables itself automatically.</span>
              )}

              {cadenceChoice === "cron" && (
                <div className="flex min-w-0 flex-col gap-1">
                  <label className={AUTOMATION_LABEL}>
                    Five-field cron expression
                    <input
                      value={input.schedule.cron ?? ""}
                      aria-invalid={!cronValid || undefined}
                      onChange={(event) => patchSchedule({ cron: event.target.value })}
                      className={`${AUTOMATION_INPUT} font-mono`}
                      placeholder="*/5 * * * *"
                    />
                  </label>
                  {!cronValid ? (
                    <span className="text-body font-normal text-destructive">
                      Enter 5 space-separated fields: minute (0–59), hour (0–23), day (1–31), month (1–12 or JAN–DEC), weekday (1–7 with Sunday = 1, or SUN–SAT).
                    </span>
                  ) : (
                    cronWeekdays && (
                      <span className="text-support font-normal text-faint">
                        Runs only on {cronWeekdays}. Weekday numbers count from Sunday = 1 to Saturday = 7.
                      </span>
                    )
                  )}
                </div>
              )}
              {!timezoneValid && (
                <span className="text-body font-normal text-destructive">Choose a valid IANA timezone (e.g. UTC or America/New_York).</span>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Where it runs and with what: settled for most, so it comes after what and when. */}
      <section className="mt-7" aria-label="Where and with what">
        <h2 className="text-body font-medium text-foreground">Where and with what</h2>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <OnyxSelect
          aria-label="Runs on"
          variant="pill"
          leadingIcon={<Monitor />}
          value={placeId}
          // Its history and its sessions are on the computer it was made on.
          disabled={!!automation || saving}
          onValueChange={setPlace}
          options={placeOptions}
        />
        <OnyxSelect
          aria-label="Project"
          variant="pill"
          leadingIcon={<FolderGit2 />}
          value={input.projectPath}
          onValueChange={(projectPath) => {
            patch({ projectPath, sessionId: null });
            if (input.issueTrigger) patchIssueTrigger({ repo: "" });
            if (input.tickets) patch({ tickets: { ...input.tickets, repo: "" } });
            if (input.eventTrigger?.source.kind === "githubPullRequest") {
              patch({ eventTrigger: { ...input.eventTrigger, source: { ...input.eventTrigger.source, repo: "" } } });
            }
          }}
          options={projectOptions}
        />
        <SessionAgentControls selection={selection} pipeline={input.tickets ? undefined : pipelineLaunch} disabled={saving} />
        {/* This computer's projects have it in their own menu. */}
        {!here && isGit && pipelineProject?.issuePipeline && !leadsToAutopilot(readiness) && <Button type="button" variant="ghost" size="sm" disabled={!!place.unavailable} onClick={() => setAutopilotOpen(true)}>Autopilot settings</Button>}
      </div>
      {place.unavailable && (
        <div role="alert" className={`${AUTOMATION_WARNING_NOTE} mt-2`}>{place.unavailable}</div>
      )}
      {!place.unavailable && <AutomationReadinessNote state={readiness} place={place.name} onAutopilot={pipelineProject && !autopilotUnread ? () => setAutopilotOpen(true) : undefined} onTrust={here ? () => void leave(() => openNewSessionWithPrompt(TRUST_PROMPT, { projectPath: input.projectPath })) : undefined} />}
      {ticket && savedInTrial && !pipelineLaunch.value.autoMerge && (
        <div role="note" aria-label="Saved in Trial" className={`${AUTOMATION_WARNING_NOTE} mt-2 flex flex-wrap items-center justify-between gap-2`}>
          <span className="min-w-0 flex-1">This automation was saved in Trial and keeps to it, though its project has left. Its runs stop at Ready to merge.</span>
          <Button type="button" variant="outline" size="xs" onClick={() => pipelineLaunch.change({ autoMerge: true })}>Merge when green</Button>
        </div>
      )}
      {ticket && !automates(pipelineLaunch.value) && (
        <div role="note" aria-label="Autopilot is off" className={`${AUTOMATION_WARNING_NOTE} mt-2`}>
          <span className="font-medium text-foreground">Autopilot is off for these tickets.</span> Each one gets code in its own worktree, but no pull request, review or merge.
        </div>
      )}

            {!polled && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <OnyxSelect
            aria-label="Run workspace"
            variant="pill"
            value={workspaceModeChoice}
            onValueChange={(next) => setWorkspaceMode(next as WorkspaceModeChoice)}
            options={workspaceOptions}
          />
          {input.workspace === "session" && (
            <OnyxSelect
              aria-label="Session"
              variant="pill"
              value={input.sessionId ?? ""}
              aria-invalid={!input.sessionId || undefined}
              onValueChange={(next) => patch({ sessionId: next || null })}
              options={[
                { value: "", label: "Choose a session" },
                ...sessions.map((session) => ({ value: session.id, label: session.title })),
              ]}
            />
          )}
        </div>
      )}

      {/* Calm contextual helper line */}
      <p className="mt-2.5 text-support text-faint">
        {polled
          ? `Uses the files and tools on ${place.inSentence}. Each matching ${input.eventTrigger?.source.kind === "githubPullRequest" ? "pull request" : "issue"} gets its own worktree and session.`
          : `Uses the files and tools on ${place.inSentence}.`}{" "}
        {here ? "Runs while this computer is awake." : `Runs there with this computer asleep or away.`}
      </p>

      {!polled && input.workspace === "session" && sessions.length === 0 && (
        <p className="mt-1.5 text-support text-muted-foreground">
          No active sessions in this project yet. Start a session first or switch to a new worktree.
        </p>
      )}

      {selection.unavailableModel && (
        <div role="alert" className={`${AUTOMATION_WARNING_NOTE} mt-3`}>
          Model no longer available: {selection.unavailableModel}. Pick another model before saving.
        </div>
      )}
      {input.mode === BYPASS_MODE && (
        <div role="note" aria-label="Full access warning" className="mt-2 flex items-start gap-1.5 text-support leading-relaxed text-muted-foreground">
          <CircleAlert aria-hidden className="mt-0.5 size-3 shrink-0 text-warning" />
          <span>
            <span className="font-medium text-foreground">Runs in {modeLabel(BYPASS_MODE)}.</span> {bypassEffect(input.harness).effect} Unattended runs never pause for approval; pick another mode above if this automation should ask.
          </span>
        </div>
      )}
      </section>

      {/* Section: tickets for what a scheduled run finds */}
      {!polled && isGit && (canOpenTickets || input.tickets) && (
        <section className="mt-6" aria-label="Tickets">
          <div className="flex flex-col gap-3.5">
            <label className="flex items-center justify-between gap-3 text-body">
              <span className="min-w-0">
                <span className="block font-medium text-foreground">Open tickets for what it finds</span>
                <span className="text-faint">The agent proposes, and TerminalX opens them. It changes no code, and is told which tickets are there already.</span>
              </span>
              <Switch
                aria-label="Open tickets for what it finds"
                checked={!!input.tickets}
                onCheckedChange={(on) => patch({ tickets: on ? { repo: ownRepo ?? "", labels: [UPKEEP_LABEL], maxOpen: 3 } : null })}
              />
            </label>
            {input.tickets && (
              <div className="automation-editor-grid grid gap-x-4 gap-y-3.5">
                <label className={AUTOMATION_LABEL}>
                  Repository
                  <input
                    value={input.tickets.repo}
                    aria-invalid={!isValidGithubRepo(input.tickets.repo) || undefined}
                    onChange={(event) => patch({ tickets: { ...input.tickets!, repo: event.target.value } })}
                    className={`${AUTOMATION_INPUT} font-mono`}
                    placeholder="owner/repo"
                  />
                </label>
                <label className={AUTOMATION_LABEL}>
                  Labels
                  <LabelListInput value={input.tickets.labels} onChange={(labels) => patch({ tickets: { ...input.tickets!, labels } })} placeholder={UPKEEP_LABEL} />
                </label>
                <label className={AUTOMATION_LABEL}>
                  Open at once, at most
                  <BoundedNumberInput min={1} max={10} value={input.tickets.maxOpen} onChange={(maxOpen) => patch({ tickets: { ...input.tickets!, maxOpen } })} />
                </label>
                <p className="col-span-2 text-support text-faint">The first label counts them. While that many are open, a run ends before an agent starts.</p>
                {ticketTaker && (
                  <div role="note" className={AUTOMATION_WARNING_NOTE}>
                    “{ticketTaker.name}” starts on these tickets by itself, so an agent works on them before anybody has read them.{ticketTaker.pipeline?.autoMerge ? " What passes the review is merged without anybody having asked for it." : ""}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {/* Progressive disclosure: More options (Templates, First check, Archiving, Starts, Advanced) */}
      <details
        open={moreOpen}
        onToggle={(event) => setMoreOpen(event.currentTarget.open)}
        data-testid="automation-more-options"
        className="mt-7 border-t border-hairline pt-4 text-body"
      >
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2 font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 [&::-webkit-details-marker]:hidden">
          <span className="inline-flex items-center gap-1.5">
            {moreOpen ? <ChevronDown className="size-3.5 text-faint" /> : <ChevronRight className="size-3.5 text-faint" />}
            More options
          </span>
          <span className="truncate text-support font-normal text-faint">
            {[
              input.precheck ? "first check" : null,
              input.runTimeoutMinutes != null ? `timeout: ${input.runTimeoutMinutes}m` : null,
              input.baseRef ? `base: ${input.baseRef}` : null,
              !polled && input.missedRunGraceMinutes !== 60 ? `grace: ${input.missedRunGraceMinutes}m` : null,
              !enabled ? "paused" : null,
            ].filter(Boolean).join(" · ") || "First check, archiving, time limit and more"}
          </span>
        </summary>

        <div className="mt-3 flex flex-col gap-4">
          <div className="automation-editor-grid grid gap-x-4 gap-y-3.5">
            <PrecheckSection input={input} onChange={(precheck) => patch({ precheck })} elsewhere={here ? undefined : place.name} />

            {input.reuseSession ? (
              <div className="col-span-2 text-support text-muted-foreground">
                Every run goes on in the one session, so there is nothing to archive.
              </div>
            ) : (
              <>
                <label className={AUTOMATION_TOGGLE_ROW}>
                  <span className="min-w-0">
                    <span className="block font-medium text-foreground">Archive each run when it completes</span>
                    <span className="text-faint">A run that fails, is stopped or waits for you stays in the sidebar. Every run stays in this history, archived or not.</span>
                  </span>
                  <Switch aria-label="Archive each run when it completes" checked={input.archiveOnComplete} onCheckedChange={(archiveOnComplete) => patch({ archiveOnComplete })} />
                </label>
                {input.archiveOnComplete && (
                  <label className={AUTOMATION_TOGGLE_ROW}>
                    <span className="min-w-0">
                      <span className="block font-medium text-foreground">Keep the latest run visible</span>
                      <span className="text-faint">The newest completed run stays in the sidebar until the next one completes.</span>
                    </span>
                    <Switch aria-label="Keep the latest run visible" checked={input.keepLatestRunVisible} onCheckedChange={(keepLatestRunVisible) => patch({ keepLatestRunVisible })} />
                  </label>
                )}
              </>
            )}

            <label className={AUTOMATION_TOGGLE_ROW}>
              <span className="min-w-0">
                <span className="block font-medium text-foreground">Enabled</span>
                <span className="text-faint">{held ? `${place.name} is not ready yet: see what is missing above.` : input.issueTrigger || input.eventTrigger ? `${input.eventTrigger?.source.kind === "linearIssue" ? "Linear" : input.eventTrigger?.source.kind === "jiraIssue" ? "Jira" : "GitHub"} is checked every ${pollMinutes} minute${pollMinutes === 1 ? "" : "s"}.` : "The scheduler checks this automation every 30 seconds."}</span>
              </span>
              <Switch checked={enabled} disabled={held} onCheckedChange={(enabled) => patch({ enabled })} />
            </label>

            {!polled && cadenceChoice !== "once" && (
              <div className="flex min-w-0 flex-col gap-1">
                <label className={AUTOMATION_LABEL}>
                  Starts
                  <input
                    type="text"
                    value={startsText}
                    aria-invalid={!dtstartValid || undefined}
                    onChange={(event) => {
                      const raw = event.target.value;
                      setStartsText(raw);
                      if (!raw.trim()) {
                        patchSchedule({ dtstart: "" });
                        return;
                      }
                      const parsed = new Date(raw.replace(" ", "T"));
                      if (Number.isFinite(parsed.getTime())) {
                        patchSchedule({ dtstart: parsed.toISOString() });
                      } else {
                        patchSchedule({ dtstart: raw });
                      }
                    }}
                    placeholder="YYYY-MM-DD HH:MM"
                    className={`${AUTOMATION_INPUT} font-mono text-code`}
                  />
                </label>
                {!dtstartValid && (
                  <span className="text-body font-normal text-destructive">Choose a valid start date and time (e.g. 2026-12-05 09:00).</span>
                )}
              </div>
            )}

            <div className="col-span-2 grid gap-x-4 gap-y-3.5 automation-editor-grid" data-testid="automation-advanced-section">
              <div className="flex min-w-0 flex-col gap-1">
                <label className={AUTOMATION_LABEL}>
                  Run timeout (minutes)
                  <input
                    type="number"
                    min={1}
                    max={1440}
                    step={1}
                    value={timeoutText}
                    data-testid="automation-run-timeout"
                    aria-invalid={!timeoutValid || undefined}
                    onChange={(event) => {
                      const raw = event.target.value;
                      setTimeoutText(raw);
                      const trimmed = raw.trim();
                      if (!trimmed) {
                        patch({ runTimeoutMinutes: null });
                        return;
                      }
                      const parsed = Number(trimmed);
                      if (/^\d+$/.test(trimmed) && Number.isInteger(parsed) && parsed >= 1 && parsed <= 1440) {
                        patch({ runTimeoutMinutes: parsed });
                      } else {
                        patch({ runTimeoutMinutes: null });
                      }
                    }}
                    placeholder="No limit"
                    className={`${AUTOMATION_INPUT} font-mono`}
                  />
                </label>
                {!timeoutValid ? (
                  <span className="text-body font-normal text-destructive">Enter a whole number from 1 to 1440 minutes, or leave blank for no limit.</span>
                ) : (
                  <span className="text-support text-faint" data-testid="automation-run-timeout-hint">
                    Stop a run once it has worked this many minutes (1–1440). The time it waits for your answer does not count. Leave blank for no limit.
                  </span>
                )}
              </div>

              {isGit && (polled || input.workspace === "newWorktree") && (
                <div className="flex min-w-0 flex-col gap-1">
                  <label className={AUTOMATION_LABEL}>
                    Base branch or ref
                    <input
                      value={input.baseRef ?? ""}
                      onChange={(event) => patch({ baseRef: event.target.value.trim() ? event.target.value : null })}
                      className={`${AUTOMATION_INPUT} font-mono`}
                      placeholder="Default branch (HEAD)"
                    />
                  </label>
                  <span className="text-support text-faint">Git ref new run worktrees branch from.</span>
                </div>
              )}

              {!polled && (
                <div className="flex min-w-0 flex-col gap-1">
                  <label className={AUTOMATION_LABEL}>
                    Missed run grace (minutes)
                    <BoundedNumberInput
                      min={0}
                      max={1440}
                      value={input.missedRunGraceMinutes}
                      onChange={(missedRunGraceMinutes) => patch({ missedRunGraceMinutes })}
                    />
                  </label>
                  <span className="text-support text-faint">Run late if the app reopens within this window; older missed runs are skipped.</span>
                </div>
              )}
            </div>
          </div>
        </div>
      </details>

      {input.harness && (
        <div className="mt-4 flex items-center justify-between gap-2 text-support text-faint">
          <span className="inline-flex items-center gap-1.5">
            <AgentMark id={input.harness} className="size-3.5" decorative />
            Runs use a real {place.harnesses.find((harness) => harness.id === input.harness)?.name ?? "agent"} session.
          </span>
          <span data-testid="automation-validation-hint" className="truncate">
            {!canSave && validationIssues[0] ? validationIssues[0] : `${bindingText("mod+enter")} saves it`}
          </span>
        </div>
      )}
    </div>
  );

  // Beside the editor, not in it: a key pressed in the one does not save the other.
  const autopilotDialog = autopilotOpen && pipelineProject && (
    <IssuePipelineSettingsDialog project={pipelineProject} open onOpenChange={(next) => {
      setAutopilotOpen(next);
      if (!next) readiness.check();
    }} />
  );

  if (presentation === "inline") {
    return (
      <>
      {autopilotDialog}
      <div
        className="automation-workspace flex h-full min-h-0 min-w-0 flex-col bg-background"
        data-testid="automation-editor-canvas"
        onKeyDown={handleKeyDown}
      >
        <form id={formId} onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
          {/* The column of `Page`, so that nothing moves sideways between the list and the editor. */}
          <div className="@container/page min-h-0 flex-1 overflow-y-scroll scrollbar-gutter-stable scrollbar-thin pt-6 pb-16 @min-[640px]/page:pt-10">
            {canvasBody}
          </div>
        </form>
      </div>
      </>
    );
  }

  return (
    <>
    {autopilotDialog}
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) void requestClose();
      }}
    >
      <DialogContent
        showClose={false}
        layout="pinned"
        width="max-w-[48rem]"
        data-testid="automation-editor-modal"
        onKeyDown={handleKeyDown}
        onEscapeKeyDown={(event) => {
          if (isDirty) {
            event.preventDefault();
            void requestClose();
          }
        }}
        onPointerDownOutside={(event) => {
          if (isDirty) {
            event.preventDefault();
            void requestClose();
          }
        }}
        className="h-[min(48rem,calc(100dvh-2.5rem))] max-h-[calc(100dvh-2.5rem)] gap-0 overflow-hidden p-0"
      >
        <div className="automation-workspace flex min-h-0 flex-1 flex-col">
        <header className="flex shrink-0 items-center justify-between gap-3 px-6 py-3.5">
          <div className="min-w-0 flex-1">
            <DialogTitle className="truncate text-body font-semibold tracking-tight text-foreground">
              {automation ? "Edit automation" : duplicateFrom ? "Duplicate automation" : "New automation"}
            </DialogTitle>
            <DialogDescription className="sr-only">
              Configure schedule, trigger, and instructions for this automation.
            </DialogDescription>
          </div>
          <Button
            variant="ghost"
            size="icon-sm"
            className="shrink-0"
            aria-label={`Back to ${backLabel.toLowerCase()}`}
            onClick={() => void requestClose()}
          >
            <X />
          </Button>
        </header>
        <form id={formId} onSubmit={handleSubmit} noValidate className="flex min-h-0 flex-1 flex-col">
          <DialogScrollArea
            aria-label="Automation configuration"
            className="mr-0 min-h-0 flex-1 rounded-none px-6 py-5 pr-6"
          >
            {canvasBody}
          </DialogScrollArea>
        </form>
        </div>
      </DialogContent>
    </Dialog>
    </>
  );
}
