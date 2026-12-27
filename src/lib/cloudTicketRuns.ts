import type { CloudAutopilotSettings, CloudScheduleEstimate, CloudScheduleGithubFilter, CloudTicketLimits } from "@/lib/api";
import type { ConfirmRequest } from "@/lib/confirm";
import { COMPUTE_ONLY, moneyText, plainWords, TICKET_EVENT } from "@terminalx/portable/ticketRuns";

/**
 * Setting up a cloud automation that tickets start: its defaults, what is
 * wrong with a form, and the words of its choices. What a run then says is in
 * `@terminalx/portable/ticketRuns`, shared with the phone.
 */

export { TICKET_EVENT };

/** A person merges until somebody deliberately says otherwise. */
export const DEFAULT_AUTOPILOT: CloudAutopilotSettings = {
  merge: "person",
  mergeMethod: "merge",
  maxReviewRounds: 3,
  acceptLocalChecks: false,
  protectedPaths: [],
};

export const DEFAULT_TICKET_LIMITS: CloudTicketLimits = { maxParallel: 2, maxRunsPerDay: 12, maxAwakeMinutes: 240, maxDailySpendMicros: null };

export const TICKET_BOUNDS = {
  maxParallel: { min: 1, max: 20 },
  maxRunsPerDay: { min: 1, max: 48 },
  maxAwakeMinutes: { min: 30, max: 1440 },
  commandChars: 500,
  paths: 20,
  pathChars: 200,
  checks: 10,
  checkChars: 200,
} as const;

export const TICKET_HOLD = "Ticket runs are turned off on this server. Nothing new starts; a run that had started can still be stopped.";

export const NO_TICKET_AGENT = "This server names no agent that can finish a ticket with nobody there.";
/** At an agent that is shown for tickets and cannot be chosen. */
export const TICKET_AGENT_LIMIT = "Asks before it commits, so it cannot finish a ticket alone.";

/** The same for all that are shown so, under the field: a button that is off has no hint to hover. */
export function ticketAgentLimits(names: readonly string[]): string | null {
  if (!names.length) return null;
  return names.length === 1 ? `${names[0]} asks before it commits, so it cannot finish a ticket alone.` : `${names.slice(0, -1).join(", ")} and ${names.at(-1)} ask before they commit, so they cannot finish a ticket alone.`;
}

/** The mode tickets start in, and the other modes that can bring a ticket to a pull request. */
export const TICKET_MODE = "bypassPermissions";
export const TICKET_MODES = [TICKET_MODE, "auto", "acceptEdits"];
export const ACCEPT_EDITS_WARNING = "The agent asks before it runs commands, so most tickets will stop and wait for you.";

/** Who may start a run, in the one sentence beside the label. */
export const TICKET_LABEL_RULE = "An open issue with this label starts a run, and only if a member of the repository wrote it or a member adds the label.";

/** What a ticket's agent gets its hands on, whoever merges. `isProtected` is undefined while the server has not said. */
export function ticketReachLines(isProtected: boolean | null | undefined): string[] {
  return [
    "It writes to this repository alone, and can read the workspace's others.",
    "It can use the workspace's secrets, except GitHub tokens and private keys that TerminalX recognizes.",
    ...(isProtected === undefined ? ["It can push to the default branch, whoever merges. Only branch protection on GitHub prevents that."] : []),
  ];
}
/** What follows from those, for whoever wants to know more. */
export const TICKET_REACH_MORE = [
  "Private packages from GitHub's registry need a GitHub token, so a ticket's VM cannot fetch them.",
  "MCP servers that are signed in as a person are held back too.",
  "A push to the default branch that nobody decided pauses the automation and says which commit it was.",
];

/** Beside "Merge when verified": GitHub runs these with a token of its own, which no rule here sees. */
export const WORKFLOW_TOKEN_NOTE = "Workflows that run on pull requests should have a read-only token: one that may write can push past these rules.";

const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : []);

/** The settings as the form shows them: what the server left out reads as its default, without being added to what is sent. */
export function autopilotShown(raw: CloudAutopilotSettings | null | undefined): CloudAutopilotSettings & { requiredChecks: string[]; mergeChangedTests: boolean } {
  const settings = { ...DEFAULT_AUTOPILOT, ...raw };
  return { ...settings, protectedPaths: list(settings.protectedPaths), requiredChecks: list(settings.requiredChecks), mergeChangedTests: settings.mergeChangedTests === true };
}

/** Whether the server knows the switch for changed tests: a saved automation has the key then, whatever it says. A new one is offered it. */
export function knowsChangedTests(saved: CloudAutopilotSettings | null | undefined): boolean {
  return !saved || Object.hasOwn(saved, "mergeChangedTests");
}

export function ticketLimitsShown(raw: CloudTicketLimits | null | undefined): CloudTicketLimits {
  return { ...DEFAULT_TICKET_LIMITS, ...raw };
}

/** One change on top of what was read, so every other key stays as it was. A blank command is no command, and its result then counts for nothing. */
export function patchAutopilot(raw: CloudAutopilotSettings | null | undefined, patch: Partial<CloudAutopilotSettings>): CloudAutopilotSettings {
  const next: CloudAutopilotSettings = { ...(raw ?? DEFAULT_AUTOPILOT), ...patch };
  if (!next.localCheckCommand?.trim()) {
    delete next.localCheckCommand;
    next.acceptLocalChecks = false;
  }
  return next;
}

/**
 * Money as typed, in whole units of the currency, to its millionths: "12.50"
 * → 12500000, blank → null (no cap), anything else → undefined. Read from the
 * digits, not through a fraction, so what was saved is what is sent back.
 */
export function capMicros(typed: string): number | null | undefined {
  const value = typed.trim();
  if (!value) return null;
  const match = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(value);
  if (!match) return undefined;
  const micros = Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0"));
  return micros > 0 ? micros : undefined;
}

/** The typed form of a stored cap: 12500000 → "12.50", null → "". */
export function capText(micros: number | null | undefined): string {
  if (typeof micros !== "number") return "";
  const fraction = String(micros % 1_000_000).padStart(6, "0").replace(/0{1,4}$/, "");
  const whole = String(Math.floor(micros / 1_000_000));
  return fraction === "00" ? whole : `${whole}.${fraction}`;
}

export const CAP_PROBLEM = "Write an amount above 0, such as 12.50, or leave it blank for no cap.";

/** A cap under one hour of the machine lets nothing start: the server keeps an hour's price free for every VM it starts. */
export function capBelowHour(typed: string, price: Pick<CloudScheduleEstimate, "currency" | "hourlyMicros"> | null | undefined): string | null {
  const cap = capMicros(typed);
  if (!cap || !price || cap >= price.hourlyMicros) return null;
  return `One hour of this machine costs ${moneyText(price.hourlyMicros, price.currency)}; the cap has to be at least that.`;
}

/** The place of the filter that names the starting label among all filters, or -1. */
export function labelFilterAt(filters: readonly CloudScheduleGithubFilter[]): number {
  return filters.findIndex((filter) => filter.field === "label" && filter.operator === "is");
}

/** The filters with the starting label set to `value`: in its own place, or first where there was none. */
export function withLabel(filters: readonly CloudScheduleGithubFilter[], value: string): CloudScheduleGithubFilter[] {
  const at = labelFilterAt(filters);
  if (at < 0) return [{ field: "label", operator: "is", value }, ...filters];
  return filters.map((filter, index) => (index === at ? { ...filter, value } : filter));
}

/** What is wrong with the ticket settings, by field; empty when they can be sent. */
export function ticketSettingsErrors(autopilot: CloudAutopilotSettings | null, spendCap: string): Partial<Record<"localCheckCommand" | "protectedPaths" | "requiredChecks" | "spendCap", string>> {
  const errors: ReturnType<typeof ticketSettingsErrors> = {};
  const { localCheckCommand, protectedPaths, requiredChecks } = autopilotShown(autopilot);
  if (localCheckCommand && (localCheckCommand.length > TICKET_BOUNDS.commandChars || /[\r\n]/.test(localCheckCommand))) errors.localCheckCommand = `One line of at most ${TICKET_BOUNDS.commandChars} characters.`;
  if (protectedPaths.length > TICKET_BOUNDS.paths) errors.protectedPaths = `At most ${TICKET_BOUNDS.paths} paths.`;
  else if (protectedPaths.some((path) => path.length > TICKET_BOUNDS.pathChars)) errors.protectedPaths = `At most ${TICKET_BOUNDS.pathChars} characters in a path.`;
  if (requiredChecks.length > TICKET_BOUNDS.checks) errors.requiredChecks = `At most ${TICKET_BOUNDS.checks} checks.`;
  else if (requiredChecks.some((name) => name.length > TICKET_BOUNDS.checkChars)) errors.requiredChecks = `At most ${TICKET_BOUNDS.checkChars} characters in a name.`;
  if (capMicros(spendCap) === undefined) errors.spendCap = CAP_PROBLEM;
  return errors;
}

/** The limits to send: what was read, with the typed cap where it says something else. */
export function limitsToSend(raw: CloudTicketLimits | null, spendCap: string): CloudTicketLimits {
  const limits = raw ?? DEFAULT_TICKET_LIMITS;
  const cap = capMicros(spendCap) ?? null;
  return cap === (limits.maxDailySpendMicros ?? null) ? limits : { ...limits, maxDailySpendMicros: cap };
}

/** A choice of the known values, with a saved one this build does not know kept as its own choice. */
export function withSaved<T extends string>(options: { value: T; label: string }[], saved: string): { value: string; label: string }[] {
  return options.some((option) => option.value === saved) ? options : [...options, { value: saved, label: plainWords(saved) }];
}

export const MERGE_CHOICES = [
  { value: "person", label: "I merge" },
  { value: "verified", label: "Merge when verified" },
];
export const MERGE_METHODS = [
  { value: "merge", label: "Merge commit" },
  { value: "squash", label: "Squash" },
  { value: "rebase", label: "Rebase" },
];

/** What stands between a ticket's pull request and a merge without a person, and who looks. */
export function verifiedRules({ acceptLocalChecks, requiredChecks = [] }: Pick<CloudAutopilotSettings, "acceptLocalChecks" | "requiredChecks">): string[] {
  return [
    "A second session has reviewed exactly this commit and left no finding of medium severity or higher open.",
    requiredChecks.length
      ? `Every GitHub check has passed, among them: ${requiredChecks.join(", ")}.`
      : acceptLocalChecks
        ? "Your check command has passed on this commit, in the VM that wrote it. That is enough where GitHub has no check; a GitHub check that is there has to pass too."
        : "Every GitHub check has passed, and there is at least one.",
    "GitHub allows the merge: no conflict, no missing required review.",
    `TerminalX's server reads the GitHub checks, the commit and the changed files on GitHub itself before it merges. ${acceptLocalChecks ? "The review and the result of your check command are the VM's own reports." : "Only the review is the VM's own report."}`,
  ];
}

/** Without it people look on GitHub for a setting they cannot find there. */
const PROTECTION_PLAN = "For a private repository GitHub offers branch protection only on a paid plan.";

/**
 * What stands behind every ticket automation on GitHub, whoever merges. The VM
 * can push, and no check of ours can keep it from the default branch; only
 * GitHub's own protection does. Null where the server did not say.
 */
export function branchProtectionNote(isProtected: boolean | null | undefined): string | null {
  if (isProtected === undefined) return null;
  if (isProtected === null) return `TerminalX could not read whether GitHub protects the default branch. Protect it: the agent can push, whoever merges. A push that nobody decided is noticed here, but only GitHub can prevent it. ${PROTECTION_PLAN}`;
  return isProtected ? null : `GitHub does not protect the default branch of this repository. Protect it: the agent can push to it, whoever merges. A push that nobody decided is noticed here, but only GitHub can prevent it. ${PROTECTION_PLAN}`;
}

type Billing = { label: string; offering?: { suspendedBilling?: string } } | null | undefined;

/** Why the provider of a workspace cannot run tickets, or null: a sleeping VM must not cost what a running one does. */
export function providerHold(provider: Billing): string | null {
  return provider?.offering?.suspendedBilling === "full-rate" ? `${provider.label} keeps charging for this machine after it is switched off, so ticket runs are not offered on it.` : null;
}

/** That nobody here knows what a sleeping VM costs, where that is so. */
export function providerUnknown(provider: Billing): string | null {
  return provider?.offering?.suspendedBilling === "unknown" ? `What ${provider.label} charges for a stopped machine is not known here.` : null;
}

/** What becomes of a ticket's VM: every ticket leaves one, which keeps its disk and counts among the organization's workspaces. */
export const TICKET_CLEANUP = { archiveOnPrMerge: true, archiveAfterDays: "3" } as const;
export function ticketCleanupLines(archiveOnPrMerge: boolean, archiveAfterDays: string): string[] {
  const days = Number(archiveAfterDays);
  const later = days >= 1 ? `kept ${days} ${days === 1 ? "day" : "days"}, then archived; deleted after the workspace's own time, 30 days unless somebody chose another.` : null;
  if (!archiveOnPrMerge && !later) return ["Nothing is archived by itself. Every ticket then leaves a VM that keeps its disk and counts among the organization's workspaces until somebody archives it."];
  return [
    ...(archiveOnPrMerge ? ["Merged or closed: archived at once, and its disk is deleted after 7 days."] : []),
    later ? `${archiveOnPrMerge ? "Everything else" : "Every ticket"}: ${later}` : "Everything else stays until somebody archives it.",
  ];
}

/** What a person merges although "Merge when verified" is chosen. The switch for changed tests is for tests that say something else, not for tests that say less. */
export const alwaysAPerson = (mergeChangedTests: boolean): string[] => [
  "Tickets written by somebody without write access to the repository.",
  "Database migrations: migration directories, .sql files, schema files.",
  "Deploy and CI configuration: everything under .github, Dockerfiles, infrastructure and hosting config.",
  ...(mergeChangedTests
    ? [
        "Fewer tests than before, a test that is skipped, a test file that is deleted or renamed, and test setup.",
        "Something taken out of an existing test with nothing in its place.",
        "A change to tests in a language TerminalX cannot count.",
      ]
    : ["Any change to an existing test, a skipped test, and test setup. New tests may be added."]),
  "Agent instructions such as AGENTS.md and CLAUDE.md, and CODEOWNERS.",
  "More than 300 changed files.",
  "Whatever the security pass flags, and the paths you add under More options.",
];

/** Asked before "Merge when verified" is chosen, each time. */
export function verifiedMergeConfirm({ acceptLocalChecks, mergeChangedTests = false }: { acceptLocalChecks: boolean; mergeChangedTests?: boolean }): ConfirmRequest {
  return {
    title: "Merge verified results without you?",
    body: [
      `TerminalX's server will merge a ticket's pull request into the default branch when a second session has reviewed the exact commit, ${acceptLocalChecks ? "every GitHub check has passed (where there is none, your check command is enough)" : "every GitHub check has passed (there must be at least one)"}, and GitHub allows the merge.`,
      "Tickets from people without write access to the repository, migrations, deploy and CI files, test setup, agent instructions, protected paths and anything the security pass flags still wait for you." + (mergeChangedTests ? "" : " So does every ticket that changes or skips an existing test; one that only adds tests does not."),
      ...(mergeChangedTests ? ["You also let it merge tickets that change existing tests. An agent could change a test until it passes, and the checks would be green. A ticket that skips a test, leaves fewer of them or takes something out of one still waits for you."] : []),
      acceptLocalChecks
        ? "The review and your check command both run in the VM that wrote the change. With no GitHub check, nothing outside that VM has tested it."
        : "The review runs in the VM that wrote the change. That is why a GitHub check has to pass as well.",
      `Protect the default branch on GitHub. Only that prevents a push past these rules; TerminalX can only notice it. ${PROTECTION_PLAN} ${WORKFLOW_TOKEN_NOTE}`,
      "It counts for tickets that start from now on. Going back to “I merge” holds for every ticket at once.",
    ].join("\n\n"),
    action: "Merge when verified",
    cancel: "I merge",
  };
}

/**
 * What an automation's tickets can cost, from the server's hourly price and
 * the limits in the form. The most in a day follows from how many VMs may be
 * awake at once: a ticket of an earlier day may wake again today.
 */
export function ticketCostLines(estimate: Pick<CloudScheduleEstimate, "currency" | "hourlyMicros">, limits: CloudTicketLimits, spendCap: string, archiveOnPrMerge = false): string[] {
  const { currency, hourlyMicros } = estimate;
  const money = (micros: number) => moneyText(micros, currency);
  const { maxParallel, maxRunsPerDay, maxAwakeMinutes } = limits;
  const cap = capMicros(spendCap);
  const vms = `${maxParallel} ${maxParallel === 1 ? "VM" : "VMs"}`;
  return [
    `Each ticket gets a VM of its own, at ${money(hourlyMicros)} an hour while it is awake. Asleep, no machine time is counted.`,
    `One ticket: at most ${maxAwakeMinutes} minutes awake in all, up to ${money((hourlyMicros * maxAwakeMinutes) / 60)}.`,
    `All tickets, by itself: at most ${vms} awake at once, up to ${money(hourlyMicros * 24 * maxParallel)} in any 24 hours, and at most ${maxRunsPerDay} started in that time. “Start now” and opening a VM by hand come on top.`,
    ...(cap ? [`Nothing new starts once ${money(cap)} is spent in 24 hours. A VM at work finishes its turn, and is put to sleep at about ${money(cap * 1.1)}.`] : []),
    ...(archiveOnPrMerge ? ["After a merged or closed ticket its disk is kept for 7 days, which some providers charge for."] : []),
    COMPUTE_ONLY,
  ];
}
