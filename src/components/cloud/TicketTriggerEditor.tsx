import { useId } from "react";
import type { CloudScheduleGithubFilter, CloudScheduleGithubTrigger, CloudSelectedRepository } from "@/lib/api";
import { Plus, Trash2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { OnyxSelect } from "@/components/ui/select";
import { AUTOMATION_INPUT, AUTOMATION_LABEL } from "@/components/automations/automationFormStyles";
import { TICKET_LABEL_RULE, labelFilterAt, withLabel, withSaved } from "@/lib/cloudTicketRuns";
import { cn } from "@/lib/cn";
import { repositoryOptions } from "./GithubTriggerEditor";

/** Filters the service allows on one trigger, the starting label among them. */
const MAX_FILTERS = 5;

/**
 * The trigger "A ticket is ready": the repository, the label that starts a
 * ticket, and any further filters. The label is a field of its own because
 * without one every new issue would start a machine.
 */
export function TicketTriggerEditor({ value, repositories, error, onChange }: {
  value: CloudScheduleGithubTrigger;
  repositories: CloudSelectedRepository[];
  /** What is wrong with the trigger, once the person has tried to save it. */
  error: string | null;
  onChange: (value: CloudScheduleGithubTrigger) => void;
}) {
  const id = useId();
  const labelAt = labelFilterAt(value.filters);
  const label = value.filters[labelAt]?.value ?? "";
  const setFilters = (filters: CloudScheduleGithubFilter[]) => onChange({ ...value, filters });
  const change = (at: number, patch: Partial<CloudScheduleGithubFilter>) =>
    setFilters(value.filters.map((filter, index) => (index === at ? { ...filter, ...patch } : filter)));
  // The label's field takes the first "label is"; the others keep their place in the list that is sent.
  const others = value.filters.map((filter, at) => ({ filter, at })).filter(({ at }) => at !== labelAt);

  return (
    <fieldset className="flex min-w-0 flex-col gap-3 rounded-xl border border-hairline bg-well/60 p-3.5 text-xs" aria-label="Ticket trigger">
      <div className="grid grid-cols-1 gap-3 @[420px]:grid-cols-2">
        <div className={AUTOMATION_LABEL}>
          <span>Repository</span>
          <OnyxSelect aria-label="GitHub repository" value={value.repositoryId} onValueChange={(repositoryId) => onChange({ ...value, repositoryId })} options={repositoryOptions(repositories)} />
        </div>
        <label className={AUTOMATION_LABEL}>
          Label that starts a ticket
          <input
            aria-label="Label that starts a ticket"
            aria-describedby={`${id}-rule`}
            aria-required
            className={AUTOMATION_INPUT}
            maxLength={255}
            placeholder="agent-ready"
            value={label}
            onChange={(event) => setFilters(withLabel(value.filters, event.target.value))}
          />
        </label>
      </div>
      <p id={`${id}-rule`} className="text-2xs leading-relaxed text-muted-foreground">{TICKET_LABEL_RULE}</p>

      <div className="flex flex-col gap-2 border-t border-hairline pt-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">More filters</span>
          <Button type="button" size="xs" variant="secondary" disabled={value.filters.length >= MAX_FILTERS}
            onClick={() => setFilters([...(labelAt < 0 ? withLabel(value.filters, "") : value.filters), { field: "label", operator: "is-not", value: "" }])}>
            <Plus /> Add filter
          </Button>
        </div>
        {others.length > 0 && <p className="text-2xs leading-relaxed text-muted-foreground">All of them must match as well. Upper and lower case do not matter.</p>}
        {others.map(({ filter, at }, row) => (
          <div key={at} className="grid grid-cols-1 gap-1.5 rounded-lg border border-hairline bg-card/60 p-2 @[440px]:grid-cols-[minmax(0,7.5rem)_minmax(0,5.5rem)_minmax(0,1fr)_auto] @[440px]:items-center">
            <OnyxSelect aria-label={`Filter ${row + 1} field`} className="h-8 text-xs" value={filter.field}
              onValueChange={(field) => change(at, { field: field as CloudScheduleGithubFilter["field"] })}
              options={withSaved([{ value: "label", label: "Label" }, { value: "author", label: "Author" }], filter.field)} />
            <OnyxSelect aria-label={`Filter ${row + 1} operator`} className="h-8 text-xs" value={filter.operator}
              onValueChange={(operator) => change(at, { operator: operator as CloudScheduleGithubFilter["operator"] })}
              options={[{ value: "is", label: "is" }, { value: "is-not", label: "is not" }]} />
            <input aria-label={`Filter ${row + 1} value`} className={cn(AUTOMATION_INPUT, "h-8 text-xs")} maxLength={255} placeholder="Value" value={filter.value}
              onChange={(event) => change(at, { value: event.target.value })} />
            <Button type="button" size="xs" variant="ghost" className="justify-self-end hover:text-destructive" aria-label={`Remove filter ${row + 1}`}
              onClick={() => setFilters(value.filters.filter((_, index) => index !== at))}>
              <Trash2 />
            </Button>
          </div>
        ))}
      </div>

      {error && <p role="status" className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive">{error}</p>}
    </fieldset>
  );
}
