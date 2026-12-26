import type { CloudScheduleGithubTrigger, CloudSelectedRepository } from "@/lib/api";
import { Plus, Trash2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { OnyxSelect } from "@/components/ui/select";
import { AUTOMATION_INPUT, AUTOMATION_LABEL, AUTOMATION_WARNING_NOTE } from "@/components/automations/automationFormStyles";
import { GITHUB_EVENTS, githubTriggerError } from "@/lib/cloudSchedules";
import { TICKET_EVENT, withSaved } from "@/lib/cloudTicketRuns";

export function repositoryOptions(repositories: CloudSelectedRepository[]) {
  return [
    { value: "", label: "Choose a selected repository" },
    ...repositories.map((repo, index) => ({
      value: repo.id ?? `__unavailable_repo_${index}`,
      label: `${repo.fullName}${!repo.id ? " (repository ID unavailable)" : repo.state !== "accessible" ? " (unavailable)" : ""}`,
      disabled: repo.state !== "accessible" || !repo.id,
    })),
  ];
}

export function GithubTriggerEditor({ value, repositories, savedEvent = null, onChange }: {
  value: CloudScheduleGithubTrigger;
  repositories: CloudSelectedRepository[];
  /** The event the automation was saved with. One of a newer server stays on offer, so a save does not change it. */
  savedEvent?: string | null;
  onChange: (value: CloudScheduleGithubTrigger) => void;
}) {
  const error = githubTriggerError(value, repositories, savedEvent);

  return (
    <fieldset
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-hairline bg-well/60 p-3.5 text-xs"
      aria-label="GitHub event trigger"
    >
      <div className="grid grid-cols-1 gap-3 @[420px]:grid-cols-2">
        <div className={AUTOMATION_LABEL}>
          <span>Repository</span>
          <OnyxSelect
            aria-label="GitHub repository"
            value={value.repositoryId}
            onValueChange={(repositoryId) => onChange({ ...value, repositoryId })}
            options={repositoryOptions(repositories)}
          />
        </div>
        <div className={AUTOMATION_LABEL}>
          <span>Event</span>
          <OnyxSelect
            aria-label="GitHub event"
            value={value.event}
            onValueChange={(event) => onChange({ ...value, event })}
            options={withSaved(GITHUB_EVENTS, savedEvent && savedEvent !== TICKET_EVENT ? savedEvent : "opened")}
          />
        </div>
      </div>

      <div className="flex flex-col gap-2 border-t border-hairline pt-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium text-foreground">Filters</span>
          <Button
            type="button"
            size="xs"
            variant="secondary"
            disabled={value.filters.length >= 5}
            onClick={() => onChange({ ...value, filters: [...value.filters, { field: "label", operator: "is", value: "" }] })}
          >
            <Plus /> Add filter
          </Button>
        </div>
        <p className="text-2xs leading-relaxed text-faint">
          All filters must match (up to five). Label and author ignore case; base branch matches exactly. Author means PR author or push sender. Base branch means PR target or pushed branch. Both label operators exclude pushes because pushes have no PR labels.
        </p>
        {value.filters.map((filter, index) => (
          <div key={index} className="grid grid-cols-1 gap-1.5 rounded-lg border border-hairline bg-card/60 p-2 @[440px]:grid-cols-[minmax(0,7.5rem)_minmax(0,5.5rem)_minmax(0,1fr)_auto] @[440px]:items-center">
            <OnyxSelect
              aria-label={`Filter ${index + 1} field`}
              className="h-8 text-xs"
              value={filter.field}
              onValueChange={(next) => onChange({ ...value, filters: value.filters.map((item, at) => at === index ? { ...item, field: next as typeof filter.field } : item) })}
              options={[
                { value: "label", label: "Label" },
                { value: "author", label: "Author" },
                { value: "baseBranch", label: "Base branch" },
              ]}
            />
            <OnyxSelect
              aria-label={`Filter ${index + 1} operator`}
              className="h-8 text-xs"
              value={filter.operator}
              onValueChange={(next) => onChange({ ...value, filters: value.filters.map((item, at) => at === index ? { ...item, operator: next as typeof filter.operator } : item) })}
              options={[
                { value: "is", label: "is" },
                { value: "is-not", label: "is not" },
              ]}
            />
            <input
              aria-label={`Filter ${index + 1} value`}
              className={`${AUTOMATION_INPUT} h-8 text-xs`}
              maxLength={255}
              placeholder="Value"
              value={filter.value}
              onChange={(e) => onChange({ ...value, filters: value.filters.map((item, at) => at === index ? { ...item, value: e.target.value } : item) })}
            />
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="justify-self-end hover:text-destructive"
              aria-label={`Remove filter ${index + 1}`}
              onClick={() => onChange({ ...value, filters: value.filters.filter((_, at) => at !== index) })}
            >
              <Trash2 />
            </Button>
          </div>
        ))}
      </div>

      <div className="flex flex-col gap-1.5 border-t border-hairline pt-2.5">
        <Checkbox
          label="Allow pull requests from forks"
          checked={value.allowForkPullRequests ?? false}
          onChange={(checked) => onChange({ ...value, allowForkPullRequests: checked })}
          className="text-foreground"
        >
          Allow pull requests from forks
        </Checkbox>
        <p className="text-2xs leading-relaxed text-faint">
          Opting in lets untrusted fork PR metadata reach the agent under this automation's credentials and approval policy.
        </p>
      </div>

      {error && (
        <p role="status" className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-2xs text-destructive">
          {error}
        </p>
      )}
      <p className={`${AUTOMATION_WARNING_NOTE} col-span-1 text-2xs`}>
        GitHub App event access and real delivery still require operator acceptance. Saving an automation does not approve installation changes or enable delivery.
      </p>
    </fieldset>
  );
}
