import { ago } from "@/lib/time";
import { useState } from "react";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { StateWord } from "@/components/ui/page";
import { ChevronRight } from "@/icons";
import {
  CHECK_LABEL,
  checkFailed,
  checkStatusLabel,
  checkCounts,
  checkSummary,
  hiddenCharacterCount,
  lineCount,
  visibleScript,
  compareDefinitions,
  formatDuration,
  observedByLabel,
  type EnvironmentDefinition,
  type EnvironmentRecipe,
  type EnvironmentRepository,
  type RecipeCheck,
  type RecipeObservations,
} from "@/lib/organizationEnvironment";

// No height limit: a script someone is about to apply is shown whole, never behind a scroll box.
const scriptClass = "whitespace-pre-wrap break-words rounded-lg bg-well px-3 py-2 font-mono text-code";

/** A proposed script in full, with its length, and with any character that would not show written out. */
function Script({ label, script }: { label: string; script: string }) {
  const hidden = hiddenCharacterCount(script);
  const lines = lineCount(script);
  return (
    <div className="flex flex-col gap-0.5">
      <pre className={scriptClass} aria-label={label}>
        {visibleScript(script)}
      </pre>
      <span className={`text-body ${hidden ? "text-destructive" : "text-muted-foreground"}`}>
        {lines} line{lines === 1 ? "" : "s"}, shown in full.
        {hidden ? ` It contains ${hidden} hidden or direction-changing character${hidden === 1 ? "" : "s"}, written out above as \u27e6U+\u2026\u27e7. Check them before applying.` : ""}
      </span>
    </div>
  );
}
const failedClass = "text-destructive";

const STATE_LABEL: Record<EnvironmentRecipe["state"], string> = { proposed: "Proposed", applied: "Applied", dismissed: "Dismissed", unknown: "In a state this version does not know" };
const CHANGE_NOTE = { added: "New repository", changed: "Changes this repository's setup", unchanged: "Same as the current template" } as const;

// "Recipe made 2h ago", or "Recipe made on Oct 1" past a week.
const formatTime = (timestamp: number | null) => {
  if (!timestamp) return "";
  const label = ago(timestamp);
  return / ago$|^just now$/.test(label) ? label : `on ${label}`;
};

function exitNote(check: Pick<RecipeCheck, "exitCode" | "durationMs">): string {
  return [check.exitCode === null ? "" : `exit ${check.exitCode}`, formatDuration(check.durationMs)].filter(Boolean).join(", ");
}

function RepositorySetup({ repository }: { repository: EnvironmentRepository }) {
  if (!repository.setup.length) return <p className="text-support text-muted-foreground">No setup steps.</p>;
  return (
    <ol className="flex flex-col gap-1">
      {repository.setup.map((step, index) => (
        <li key={index} className="flex flex-col gap-0.5">
          <span className="text-support text-muted-foreground">
            Step {index + 1}, in {step.workingDirectory === "." ? "the repository root" : step.workingDirectory}
          </span>
          <Script label={`Script of step ${index + 1}`} script={step.script} />
        </li>
      ))}
    </ol>
  );
}

/** What a proposal would change and how its checks ended: the machine script and each repository apart, the five results on their own rows. */
export function RecipeDetails({ definition, observations, current }: { definition: EnvironmentDefinition; observations: RecipeObservations; current: EnvironmentDefinition | null }) {
  const comparison = compareDefinitions(current, definition);
  return (
    <>
      <p className="text-support text-muted-foreground" aria-label="Who observed the results">
        {observedByLabel(observations.observedBy)}
      </p>

      <section aria-label="Proposed machine setup" className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2 text-body font-medium">
          <span>Machine install script</span>
          <span className="text-support font-normal text-muted-foreground">{comparison.machineChanged ? "Changes the current script" : "Same as the current template"}</span>
        </div>
        {definition.installScript ? <Script label="Proposed machine install script" script={definition.installScript} /> : <p className="text-support text-muted-foreground">No machine install script.</p>}
        {observations.machine && (
          <p className={`text-body ${checkFailed(observations.machine) ? failedClass : "text-muted-foreground"}`}>
            Result: {checkStatusLabel({ ...observations.machine, preexisting: false })}
            {exitNote(observations.machine) ? ` (${exitNote(observations.machine)})` : ""}
          </p>
        )}
      </section>

      {comparison.repositories.map(({ repository, change }) => {
        const results = observations.repositories.find((candidate) => candidate.owner.toLowerCase() === repository.owner.toLowerCase() && candidate.name.toLowerCase() === repository.name.toLowerCase());
        const label = `${repository.owner}/${repository.name}`;
        return (
          <section key={label} aria-label={`Proposed setup for ${label}`} className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-2 text-body font-medium">
              <span className="min-w-0 truncate">
                {label} <span className="font-normal text-muted-foreground">on {repository.defaultBranch}</span>
              </span>
              <span className="shrink-0 text-support font-normal text-muted-foreground">{CHANGE_NOTE[change]}</span>
            </div>
            <RepositorySetup repository={repository} />
            {results?.commit && (
              <p className="text-support text-muted-foreground">
                Checked at commit <span className="font-mono">{results.commit.slice(0, 12)}</span>, fetched from GitHub.
              </p>
            )}
            {results ? (
              <table className="w-full table-fixed text-left text-body" aria-label={`Results for ${label}`}>
                <thead className="text-muted-foreground">
                  <tr>
                    <th className="w-14 py-0.5 font-normal">Check</th>
                    <th className="py-0.5 font-normal">Command</th>
                    <th className="w-40 py-0.5 font-normal">Result</th>
                  </tr>
                </thead>
                <tbody>
                  {results.checks.map((check) => (
                    <tr key={check.kind} className="align-top">
                      <td className="py-0.5">{CHECK_LABEL[check.kind]}</td>
                      <td className="break-all py-0.5 pr-2 font-mono">{check.command || "none"}</td>
                      <td className={`py-0.5 ${checkFailed(check) ? failedClass : ""}`}>
                        {checkStatusLabel(check)}
                        {exitNote(check) ? ` (${exitNote(check)})` : ""}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <p className="text-support text-muted-foreground">No results were recorded for this repository.</p>
            )}
          </section>
        );
      })}

      {comparison.removed.length > 0 && (
        <p className="text-body text-warning">
          Applying removes {comparison.removed.map((repository) => `${repository.owner}/${repository.name}`).join(", ")} from the template.
        </p>
      )}
    </>
  );
}

function RecipeCard({
  recipe,
  current,
  currentRevision,
  busy,
  unsavedTemplate,
  onApply,
  onDismiss,
}: {
  recipe: EnvironmentRecipe;
  current: EnvironmentDefinition | null;
  currentRevision: number;
  busy: string | null;
  unsavedTemplate: boolean;
  onApply: (recipe: EnvironmentRecipe) => void;
  onDismiss: (recipe: EnvironmentRecipe) => void;
}) {
  const [open, setOpen] = useState(recipe.state === "proposed");
  const [confirming, setConfirming] = useState(false);
  const { observations } = recipe;
  const name = `Recipe made ${formatTime(recipe.createdAt)}`;
  // The template moved on since this was proposed: applying would overwrite
  // what someone saved meanwhile, so the server refuses it.
  const stale = recipe.state === "proposed" && recipe.baseRevision !== currentRevision;
  const failures = checkCounts(observations).failed;
  const summary = checkSummary(observations);

  return (
    <li className="border-t border-hairline py-3 first:border-t-0" aria-label={name}>
      <div className="flex items-center justify-between gap-2">
        <button type="button" className="flex min-w-0 items-center gap-1.5 rounded text-left text-body font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/45" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ChevronRight aria-hidden className={`size-4 shrink-0 text-faint transition-transform ${open ? "rotate-90" : ""}`} />{name}
        </button>
        <StateWord tone={recipe.state === "applied" ? "done" : recipe.state === "proposed" ? "attention" : "neutral"} className="shrink-0">
          {STATE_LABEL[recipe.state]}{recipe.state === "applied" && recipe.appliedRevision !== null ? ` as revision ${recipe.appliedRevision}` : ""}
        </StateWord>
      </div>
      <p className={`mt-1 ps-5.5 text-body ${failures ? failedClass : "text-muted-foreground"}`}>
        {summary}
      </p>
      {open && (
        <div className="tx-unfold mt-3 flex flex-col gap-4 ps-5.5">
          <RecipeDetails definition={recipe.definition} observations={observations} current={current} />

          {recipe.state === "proposed" && (
            <div className="flex flex-col gap-1.5">
              {stale && (
                <p className="text-body text-warning">
                  The template has changed since this was proposed (it was made against revision {recipe.baseRevision}; the template is at {currentRevision}), so it can no longer be applied. Dismiss it and configure again.
                </p>
              )}
              {confirming ? (
                <div className="flex flex-wrap items-center gap-2">
                  <p className="min-w-0 flex-1 text-body">
                    Replace the template's machine script and repository setup with this recipe? {summary} Nothing is built until you build a version.
                  </p>
                  <Button size="sm" disabled={Boolean(busy)} onClick={() => onApply(recipe)}>
                    {busy === `apply:${recipe.id}` ? <ProcessingMark size="icon" tone="current" decorative /> : "Apply to template"}
                  </Button>
                  <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => setConfirming(false)}>
                    Cancel
                  </Button>
                </div>
              ) : (
                <div className="flex gap-2">
                  <Button size="sm" variant="secondary" disabled={Boolean(busy) || stale || unsavedTemplate} onClick={() => setConfirming(true)}>
                    Apply…
                  </Button>
                  <Button size="sm" variant="ghost" disabled={Boolean(busy)} onClick={() => onDismiss(recipe)}>
                    {busy === `dismiss:${recipe.id}` ? <ProcessingMark size="icon" tone="current" decorative /> : "Dismiss"}
                  </Button>
                  {unsavedTemplate && !stale && <span className="self-center text-support text-muted-foreground">Save or discard your template changes first.</span>}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

/** Recipes as proposals: what each would change, apart from how its checks ended. */
export function EnvironmentRecipes({
  recipes,
  current,
  currentRevision,
  busy,
  unsavedTemplate,
  onApply,
  onDismiss,
}: {
  recipes: EnvironmentRecipe[];
  current: EnvironmentDefinition | null;
  currentRevision: number;
  busy: string | null;
  /** Applying replaces the template, so unsaved edits to it are settled first. */
  unsavedTemplate: boolean;
  onApply: (recipe: EnvironmentRecipe) => void;
  onDismiss: (recipe: EnvironmentRecipe) => void;
}) {
  return (
    <section className="mt-3 flex flex-col gap-1.5" aria-label="Environment recipes">
      <div>
        <div className="text-body font-medium">Recipes</div>
        <p className="text-support text-muted-foreground">Proposed machine and repository setups, with how their checks ended. Nothing changes until an admin applies one, and applying builds nothing.</p>
      </div>
      {recipes.length ? (
        <ul className="flex flex-col">
          {recipes.map((recipe) => (
            <RecipeCard key={recipe.id} recipe={recipe} current={current} currentRevision={currentRevision} busy={busy} unsavedTemplate={unsavedTemplate} onApply={onApply} onDismiss={onDismiss} />
          ))}
        </ul>
      ) : (
        <p className="text-support text-muted-foreground">No recipes yet.</p>
      )}
    </section>
  );
}
