import type { Automation, AutomationInput, AutomationIssueTrigger } from "@/types/automations";
import { DEFAULT_AUTOMATION_MODE } from "@/lib/models";
import type { PipelineLaunch } from "@/lib/pipelineLaunch";

/**
 * The automations most projects want, ready but for what only a person knows:
 * which project, which label, who merges. Everything else starts at what the
 * full editor would, and is changed there.
 */

/** What the short forms ask for besides their own sentence. */
export interface StarterAgent {
  projectPath: string;
  harness: string;
  model: string;
  effort: string | null;
  mode: string;
}

/**
 * The mode a ready-made automation starts in. Claude Code judges in Auto by
 * itself what is safe to do, so nothing waits for a person and it still does
 * not do everything. An agent without that runs as any other automation.
 */
export function starterMode(harness: string): string {
  return harness === "claude" ? "auto" : DEFAULT_AUTOMATION_MODE;
}

export const TICKET_LABEL = "terminalx";
export const UPKEEP_LABEL = "upkeep";

/** What a run is told to do with a GitHub issue. `{{…}}` is filled in for each. */
export const TICKET_PROMPT =
  "Work on GitHub issue #{{number}}: {{title}}\n\n{{body}}\n\nLabels: {{labels}}\nIssue: {{url}}\n\nImplement the requested change and summarise what changed.";

function timezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function base(agent: StarterAgent): Omit<AutomationInput, "name" | "prompt" | "schedule" | "issueTrigger"> {
  return {
    enabled: true,
    ...agent,
    workspace: "newWorktree",
    sessionId: null,
    reuseSession: false,
    archiveOnComplete: true,
    keepLatestRunVisible: false,
    baseRef: null,
    precheck: null,
    missedRunGraceMinutes: 60,
    runTimeoutMinutes: null,
    eventTrigger: null,
  };
}

/** The label an issue search asks for, when it asks for one: `label:terminalx`, `label:"needs work"`. */
export function searchedLabel(query: string): string | null {
  const found = /(?:^|\s)label:(?:"([^"]+)"|([^\s,]+))/i.exec(query);
  return found ? (found[1] ?? found[2] ?? null) : null;
}

/** The label a ticket needs for `automation` to start on it, in `repo`. */
export function ticketLabelOf(automation: Pick<Automation, "issueTrigger">, repo: string): string | null {
  const trigger = automation.issueTrigger;
  return trigger && trigger.repo.toLowerCase() === repo.toLowerCase() ? searchedLabel(trigger.query) : null;
}

/** GitHub's limit for a label, and what is left of it for one that gets `-failed` after it. */
const LABEL_LIMIT = 50;
export const TICKET_LABEL_LIMIT = LABEL_LIMIT - "-failed".length;

/** The labels a search asks for (`wanted`: one of each group) and those it leaves out, in lower case. */
function labelsIn(query: string): { wanted: string[][]; unwanted: string[] } {
  const wanted: string[][] = [];
  const unwanted: string[] = [];
  for (const [, not, list] of query.matchAll(/(?:^|\s)(-?)label:((?:"[^"]*"|[^\s",]+)(?:,(?:"[^"]*"|[^\s",]+))*)/gi)) {
    const names = [...list!.matchAll(/"([^"]*)"|([^",]+)/g)].map((name) => (name[1] ?? name[2] ?? "").trim().toLowerCase());
    if (not) unwanted.push(...names);
    else wanted.push(names);
  }
  return { wanted, unwanted };
}

/**
 * The automation that starts on tickets with `labels` in `repo`, so that an
 * agent works on them before a person has read them. One that asks for no
 * label takes every issue, these too. What else it asks for (an author, a
 * word) may still leave them out: said once too often is better than not.
 */
export function takerOf<T extends Pick<Automation, "issueTrigger">>(automations: T[], repo: string, labels: string[]): T | undefined {
  const names = labels.map((label) => label.trim().toLowerCase());
  return automations.find(({ issueTrigger: trigger }) => {
    if (!trigger || trigger.repo.trim().toLowerCase() !== repo.trim().toLowerCase()) return false;
    const { wanted, unwanted } = labelsIn(trigger.query);
    return wanted.every((group) => group.some((name) => names.includes(name))) && !unwanted.some((name) => names.includes(name));
  });
}

/** An automation that starts on a label alone, so that a ticket with it is sure to be taken. */
export function takesByLabelAlone(automation: Pick<Automation, "issueTrigger">, repo: string): boolean {
  const label = ticketLabelOf(automation, repo);
  return !!label && automation.issueTrigger!.query.trim() === ticketTrigger(repo, label, false).query;
}

/** Why a label cannot be used, or null. A quote would end the search it is put into. */
export function labelProblem(label: string, limit = LABEL_LIMIT): string | null {
  const text = label.trim();
  if (!text) return "Name the label.";
  if (/[",]/.test(text)) return "A label here cannot contain a quote or a comma.";
  return text.length > limit ? `A label here can have ${limit} characters.` : null;
}

export function ticketTrigger(repo: string, label: string, runOnExisting: boolean): AutomationIssueTrigger {
  const name = label.trim();
  return {
    provider: "github",
    repo,
    query: `label:${/\s/.test(name) ? `"${name}"` : name} state:open`,
    pollIntervalMinutes: 5,
    maxRunsPerTick: 3,
    runOnExisting,
    report: {
      comment: true,
      addLabels: [`${name}-done`],
      removeLabels: [name],
      openPr: false,
      onFailure: { comment: true, addLabels: [`${name}-failed`] },
    },
  };
}

/** Every label a ticket automation puts on or looks for. */
export function ticketLabels(trigger: AutomationIssueTrigger): string[] {
  const asked = searchedLabel(trigger.query);
  return [...(asked ? [asked] : []), ...trigger.report.addLabels, ...trigger.report.onFailure.addLabels];
}

export function ticketStarter(agent: StarterAgent, projectName: string, trigger: AutomationIssueTrigger, pipeline: PipelineLaunch): AutomationInput {
  return {
    ...base(agent),
    name: `Tickets of ${projectName}`,
    prompt: TICKET_PROMPT,
    schedule: { kind: "preset", preset: "daily", hour: 9, minute: 0, weekdays: [], timezone: timezone(), dtstart: new Date().toISOString() },
    issueTrigger: trigger,
    pipeline,
  };
}

export const UPKEEP_PROMPT = `Look through this repository for upkeep: work nobody asked for that makes the next change slower or riskier. Look for:

1. What people and agents are told that is no longer true: a path, command, name or rule in AGENTS.md, CLAUDE.md, CONTRIBUTING.md or the README that does not match the code. Run the commands that are safe to run.
2. Tests that do not hold: run the project's own check twice on the unchanged code. One that fails, or gives two answers, is a finding.
3. Rules without a test: something the documentation or a comment promises, and nothing would notice if it broke.
4. Dependencies nothing uses, and those with a known security advisory that this code can reach. The second kind is about security: mark it so.
5. Dead code: something nothing calls any more, checked by searching for its uses, configuration and scripts included.
6. A TODO whose condition has come true, or a workaround for something that is fixed.

Leave out taste, style, large redesigns and anything you could not check. A few findings that hold are worth more than many that might.`;

export function upkeepStarter(agent: StarterAgent, projectName: string, { repo, day, maxOpen, startLabel }: { repo: string; day: string; maxOpen: number; startLabel: string | null }): AutomationInput {
  return {
    ...base(agent),
    name: `Upkeep of ${projectName}`,
    prompt: UPKEEP_PROMPT,
    schedule: { kind: "preset", preset: "weekly", hour: 9, minute: 0, weekdays: [day], timezone: timezone(), dtstart: new Date().toISOString() },
    // A computer that was off on the day looks when it is on again.
    missedRunGraceMinutes: 24 * 60,
    issueTrigger: null,
    pipeline: { autoMerge: false, resolveConflicts: false },
    tickets: { repo, labels: [UPKEEP_LABEL, ...(startLabel ? [startLabel] : [])], maxOpen },
  };
}

/**
 * Prepares a project for agents that work alone. The proof is not theirs to
 * give: `terminalx prove` breaks the rules in a fresh copy and says which the
 * check notices.
 */
export const PREPARE_PROMPT = `Prepare this project for coding agents that work on their own. Two things come out of it: instructions that are true, and one check that notices when a rule is broken.

1. Read the project first: what it is for, how it is built, run and tested, what CI runs, and what its code and comments promise. Read AGENTS.md, CLAUDE.md, CONTRIBUTING.md and the README if they are there.
2. Find the one command that checks the whole project, or put it together from what is there. It exits with 0 only if everything holds, and works in a fresh copy of the repository. Add no new tool or dependency where the project can do without.
3. Write AGENTS.md, 150 lines at most: what the project is in two sentences, where things live, how to set up and check it, the rules one cannot see in the code, the traps, and what done means. If one is there, correct and shorten it, and keep what is true. Every path in it exists, and every command in it you have run. If there is no CLAUDE.md, add one with the single line "@AGENTS.md"; one with content of its own stays.
4. Name the rules that matter most, five to twelve: what the program must do, not how the code looks. Where no test holds a rule, add one.
5. Commit, then prove it. Write a JSON file outside the repository: a list of {"rule", "file", "find", "replace"}, one small edit for each rule that breaks it in the program itself, never in a test. "find" is text that is in the file exactly once. Then run:

   terminalx prove --check "<the check>" --setup "<what a fresh copy needs first, or leave --setup out>" --breaks <the file>

   (On a computer without the app the command is \`terminalx-serve prove\`.) A rule it calls MISSED has no test that holds it: add one, commit, and run it again.
6. If you find a bug on the way, do not mend it here. Write it down.

At the end, tell me in plain words: what you changed, the check command, the last output of \`terminalx prove\` word for word, the bugs you found with the line they are on, and what only I can decide. If the check is worth it, say that I can enter it in TerminalX under the project's Autopilot settings as the local check command.`;
