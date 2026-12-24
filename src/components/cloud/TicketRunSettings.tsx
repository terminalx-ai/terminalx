import { useState, type ReactNode } from "react";
import { ChevronDown, ChevronRight } from "@/icons";
import { Segmented, SettingRow, Switch } from "@/components/ui/controls";
import { AUTOMATION_INPUT, AUTOMATION_LABEL, BoundedNumberInput } from "@/components/automations/automationFormStyles";
import { changedTestsText } from "@terminalx/portable/ticketRuns";
import type { CloudAutopilotSettings, CloudTicketLimits } from "@/lib/api";
import {
  MERGE_CHOICES,
  MERGE_METHODS,
  TICKET_BOUNDS,
  TICKET_REACH_MORE,
  WORKFLOW_TOKEN_NOTE,
  alwaysAPerson,
  autopilotShown,
  branchProtectionNote,
  patchAutopilot,
  ticketLimitsShown,
  ticketReachLines,
  verifiedMergeConfirm,
  verifiedRules,
  withSaved,
} from "@/lib/cloudTicketRuns";
import { confirmInApp } from "@/lib/confirm";
import { cn } from "@/lib/cn";

const ROUNDS = ["1", "2", "3", "4", "5"];
const COMMAND_INPUT = "h-8 w-full min-w-0 rounded-lg border border-hairline bg-well px-2.5 font-mono text-xs text-foreground outline-none transition-colors placeholder:text-placeholder hover:border-hairline-strong focus-visible:border-ring/50 focus-visible:ring-2 focus-visible:ring-ring/20 @[480px]:w-56";

const LINES_INPUT = "resize-y rounded-md bg-well px-2 py-1.5 font-mono text-xs outline-none placeholder:text-placeholder focus-visible:ring-2 focus-visible:ring-ring/40";
const linesOf = (typed: string) => typed.split("\n").map((line) => line.trim()).filter(Boolean);

type Errors = Partial<Record<string, string>>;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <fieldset aria-label={title} className="flex min-w-0 flex-col rounded-xl border border-hairline bg-well/60 px-3.5 py-2.5">
      <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
      {children}
    </fieldset>
  );
}

function Points({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <p className="font-medium text-foreground">{title}</p>
      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
        {items.map((item) => <li key={item}>{item}</li>)}
      </ul>
    </div>
  );
}

/** What the folded options hold that is not as a new automation has it, so nothing set there goes unseen; else what they are. */
function moreSummary(settings: ReturnType<typeof autopilotShown>): string {
  const method = settings.mergeMethod !== "merge" ? withSaved(MERGE_METHODS, settings.mergeMethod).find((option) => option.value === settings.mergeMethod)?.label : null;
  const paths = settings.protectedPaths.length;
  const checks = settings.requiredChecks.length;
  const set = [
    method,
    settings.maxReviewRounds !== 3 ? `${settings.maxReviewRounds} review ${settings.maxReviewRounds === 1 ? "round" : "rounds"}` : null,
    checks ? `${checks} required ${checks === 1 ? "check" : "checks"}` : null,
    paths ? `${paths} protected ${paths === 1 ? "path" : "paths"}` : null,
  ].filter(Boolean);
  return set.join(" · ") || "Merge method, review rounds, checks, protected paths";
}

/** What a ticket's agent can reach, said for every ticket automation, and what was held back from it. */
export function TicketReach({ isProtected, withheld }: { isProtected: boolean | null | undefined; withheld: string | null }) {
  const branchNote = branchProtectionNote(isProtected);
  const [moreOpen, setMoreOpen] = useState(false);
  return (
    <Section title="What a ticket's agent can reach">
      <ul className="mt-1.5 list-disc space-y-0.5 pl-4 text-2xs leading-relaxed text-muted-foreground">
        {ticketReachLines(isProtected).map((line) => <li key={line}>{line}</li>)}
      </ul>
      {withheld && <p className="mt-1.5 text-2xs leading-relaxed text-foreground wrap-anywhere">{withheld}</p>}
      {branchNote && <p data-testid="branch-protection-note" className="mt-1.5 rounded-lg border border-warning/30 bg-warning/10 px-2.5 py-2 text-2xs text-foreground">{branchNote}</p>}
      <details open={moreOpen} onToggle={(event) => setMoreOpen(event.currentTarget.open)} className="py-1.5 text-2xs text-muted-foreground">
        <summary className="inline-flex cursor-pointer list-none items-center gap-1 rounded font-medium outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 [&::-webkit-details-marker]:hidden">
          {moreOpen ? <ChevronDown aria-hidden className="size-3" /> : <ChevronRight aria-hidden className="size-3" />}
          Learn more
        </summary>
        <ul className="mt-1 list-disc space-y-0.5 pl-4 leading-relaxed">
          {TICKET_REACH_MORE.map((line) => <li key={line}>{line}</li>)}
        </ul>
      </details>
    </Section>
  );
}

/**
 * How Autopilot carries a ticket on: the same settings, words and order as a
 * project's Autopilot settings, with the rarely used ones folded. A person
 * merges unless "Merge when verified" was chosen and confirmed here.
 */
export function TicketAutopilotSettings({ value, changedTestsKnown, errors, onChange }: {
  value: CloudAutopilotSettings | null;
  /** Whether the server has the switch for changed tests. */
  changedTestsKnown: boolean;
  errors: Errors;
  onChange: (value: CloudAutopilotSettings) => void;
}) {
  const settings = autopilotShown(value);
  const [moreOpen, setMoreOpen] = useState(false);
  // As typed: a trailing new line is not a path yet, and must not vanish under the cursor.
  const [paths, setPaths] = useState(settings.protectedPaths.join("\n"));
  const [checks, setChecks] = useState(settings.requiredChecks.join("\n"));
  const patch = (change: Partial<CloudAutopilotSettings>) => onChange(patchAutopilot(value, change));
  const verified = settings.merge === "verified";
  const hasCommand = Boolean(settings.localCheckCommand?.trim());

  const chooseMerge = async (merge: string) => {
    if (merge === settings.merge) return;
    if (merge === "verified" && !(await confirmInApp(verifiedMergeConfirm(settings)))) return;
    patch({ merge });
  };
  // Dropping the need for a GitHub check while results merge by themselves is the same act again.
  const acceptLocal = async (acceptLocalChecks: boolean) => {
    if (acceptLocalChecks && verified && !(await confirmInApp(verifiedMergeConfirm({ ...settings, acceptLocalChecks: true })))) return;
    patch({ acceptLocalChecks });
  };
  // So is letting a changed test through: what the checks prove rests on the tests.
  const mergeChanged = async (mergeChangedTests: boolean) => {
    if (mergeChangedTests && !(await confirmInApp(verifiedMergeConfirm({ ...settings, mergeChangedTests })))) return;
    patch({ mergeChangedTests });
  };

  return (
    <Section title="Autopilot">
      <SettingRow stacked="narrow"
        label="When a run is ready to merge"
        description={verified ? `It merges once verified. ${changedTestsText(settings)}` : settings.merge === "person" ? "It stops at Ready to merge, for you to merge." : "Set by a newer version of TerminalX. It stays as it is until you choose."}
        control={<Segmented packed aria-label="When a run is ready to merge" value={settings.merge} onChange={(merge) => void chooseMerge(merge)} options={withSaved(MERGE_CHOICES, settings.merge)} />}
      />
      {verified && (
        <div data-testid="ticket-verified-rules" className="mb-2.5 flex flex-col gap-2.5 rounded-xl border border-hairline bg-card px-3.5 py-2.5 text-xs leading-relaxed">
          <Points title="It merges only when all of this holds" items={verifiedRules(settings)} />
          <Points title="Always left for a person" items={alwaysAPerson(settings.mergeChangedTests)} />
          <p className="text-foreground">{WORKFLOW_TOKEN_NOTE}</p>
          {changedTestsKnown && (
            <div className="border-t border-hairline">
              <SettingRow stacked="narrow"
                label="Also merge when existing tests were changed"
                description="Off: such a ticket waits for you. On: an agent could change a test until it passes. Turning it on applies to tickets that start from now on, turning it off at once."
                control={<Switch aria-label="Also merge when existing tests were changed" checked={settings.mergeChangedTests} onCheckedChange={(checked) => void mergeChanged(checked)} />}
              />
            </div>
          )}
        </div>
      )}
      <SettingRow stacked="narrow"
        label="Local check command"
        description="The VM runs this command on the final reviewed head, with a 30-minute timeout. Leave empty to use hosted checks."
        control={
          <input aria-label="Local check command" className={COMMAND_INPUT} maxLength={TICKET_BOUNDS.commandChars} placeholder="pnpm test" spellCheck={false}
            value={settings.localCheckCommand ?? ""} onChange={(event) => patch({ localCheckCommand: event.target.value })} />
        }
      />
      {errors.localCheckCommand && <p role="status" className="pb-2 text-2xs text-destructive">{errors.localCheckCommand}</p>}
      <SettingRow stacked="narrow"
        disabled={!hasCommand}
        label="Its result is enough without a GitHub check"
        description="Weaker proof: the VM that wrote the change also runs this check. For a repository without checks on GitHub; one that is there still has to pass. Requires a local check command."
        control={<Switch aria-label="Its result is enough without a GitHub check" disabled={!hasCommand} checked={settings.acceptLocalChecks} onCheckedChange={(checked) => void acceptLocal(checked)} />}
      />
      <details open={moreOpen} onToggle={(event) => setMoreOpen(event.currentTarget.open)} data-testid="ticket-more-options" className="mt-1.5 rounded-xl py-2.5 @[480px]:border @[480px]:border-hairline @[480px]:bg-card @[480px]:px-3.5">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded text-xs font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/40 [&::-webkit-details-marker]:hidden">
          <span className="inline-flex shrink-0 items-center gap-1.5">
            {moreOpen ? <ChevronDown aria-hidden className="size-3.5" /> : <ChevronRight aria-hidden className="size-3.5" />}
            More options
          </span>
          <span className="truncate font-normal">{moreSummary(settings)}</span>
        </summary>
        <div className="flex flex-col">
          <SettingRow stacked="narrow"
            label="Merge method"
            description="The repository must allow it; branch protection is never bypassed."
            control={<Segmented packed aria-label="Merge method" value={settings.mergeMethod} onChange={(mergeMethod) => patch({ mergeMethod })} options={withSaved(MERGE_METHODS, settings.mergeMethod)} />}
          />
          <SettingRow stacked="narrow"
            label="Review rounds"
            description="Then open findings are left to you."
            control={<Segmented aria-label="Review rounds" value={String(settings.maxReviewRounds)} onChange={(rounds) => patch({ maxReviewRounds: Number(rounds) })}
              options={withSaved(ROUNDS.map((round) => ({ value: round, label: round })), String(settings.maxReviewRounds))} />}
          />
          <label className="flex flex-col gap-1 py-2 text-xs">
            <span className="text-sm font-medium">Checks that must pass</span>
            <span className="leading-relaxed text-muted-foreground">For “Merge when verified”: the full name of a check on GitHub, one per line. Empty: at least one GitHub check, whichever it is. Naming the check that runs your tests is safer, since a preview deployment also reports a passed check. If your tests run outside GitHub Actions, name them here; to be sure that a merge waits for them, also make them required on GitHub.</span>
            <textarea aria-label="Checks that must pass" rows={2} spellCheck={false} placeholder="At least one GitHub check" value={checks}
              onChange={(event) => {
                setChecks(event.target.value);
                patch({ requiredChecks: linesOf(event.target.value) });
              }}
              className={LINES_INPUT} />
          </label>
          <label className="flex flex-col gap-1 py-2 text-xs">
            <span className="text-sm font-medium">Paths always left for a person</span>
            <span className="leading-relaxed text-muted-foreground">One per line, written as in a .gitignore. Added to migrations, deploy and CI files, which always are.</span>
            <textarea aria-label="Protected paths" rows={3} spellCheck={false} placeholder={"src/billing/\n*.plist"} value={paths}
              onChange={(event) => {
                setPaths(event.target.value);
                patch({ protectedPaths: linesOf(event.target.value) });
              }}
              className={LINES_INPUT} />
          </label>
        </div>
      </details>
      {/* Outside the fold: a problem there must not hide in it. */}
      {errors.requiredChecks && <p role="status" className="pt-2 text-2xs text-destructive">Checks that must pass: {errors.requiredChecks}</p>}
      {errors.protectedPaths && <p role="status" className="pt-2 text-2xs text-destructive">Protected paths: {errors.protectedPaths}</p>}
    </Section>
  );
}

const LIMITS = [
  { key: "maxParallel", label: "VMs at once", hint: "Awake or starting. One that sleeps does not count." },
  { key: "maxRunsPerDay", label: "Tickets per day", hint: "Started in any 24 hours." },
  { key: "maxAwakeMinutes", label: "Awake minutes per ticket", hint: "In all. Then its VM sleeps until you look." },
] as const;

/** What the automation may use. The three numbers always hold; the spending cap is optional. */
export function TicketLimitFields({ value, spendCap, currency, errors, onChange, onSpendCap }: {
  value: CloudTicketLimits | null;
  spendCap: string;
  /** The currency the server prices in; null until it has said so. */
  currency: string | null;
  errors: Errors;
  onChange: (value: CloudTicketLimits) => void;
  onSpendCap: (typed: string) => void;
}) {
  const limits = ticketLimitsShown(value);
  // A saved number above the bounds of this build is a newer server's: leaving the field must not lower it.
  const [saved] = useState(limits);
  return (
    <Section title="Limits">
      <div className="mt-2 grid grid-cols-1 gap-3 @[420px]:grid-cols-2">
        {LIMITS.map(({ key, label, hint }) => (
          <div key={key} className={AUTOMATION_LABEL}>
            <span>{label}</span>
            <BoundedNumberInput aria-label={label} min={TICKET_BOUNDS[key].min} max={Math.max(TICKET_BOUNDS[key].max, saved[key])} value={limits[key]} onChange={(next) => onChange({ ...limits, [key]: next })} />
            <span className="text-2xs font-normal text-muted-foreground">{hint}</span>
          </div>
        ))}
        <label className={AUTOMATION_LABEL}>
          <span>Spend per day{currency ? ` (${currency})` : ""}</span>
          <input aria-label="Spend per day" inputMode="decimal" placeholder="No cap" className={cn(AUTOMATION_INPUT, "tabular-nums")} value={spendCap} aria-invalid={errors.spendCap ? true : undefined} onChange={(event) => onSpendCap(event.target.value)} />
          {errors.spendCap
            ? <span role="status" className="text-2xs font-normal text-destructive">{errors.spendCap}</span>
            : <span className="text-2xs font-normal text-muted-foreground">Computer time in any 24 hours.</span>}
        </label>
      </div>
    </Section>
  );
}
