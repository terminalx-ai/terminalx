import { useEffect, useState } from "react";
import { Check, ChevronDown, CircleDot, UserRound } from "@/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { STATE_CHOICES, type IssueListFilter } from "@/lib/issueListFilter";
import { cn } from "@/lib/cn";

/** A Jira project key: capital letters, digits and underscores, starting with a letter. */
export const isJiraProjectKey = (key: string) => /^[A-Z][A-Z0-9_]+$/.test(key);

/**
 * The Jira list's filters: the project it lists (kept where Linear's team
 * is, per TerminalX project), open or all, and only the reader's own.
 */
export function JiraListFilters({ filter, onChange }: { filter: IssueListFilter; onChange: (filter: IssueListFilter) => void }) {
  const set = (patch: Partial<IssueListFilter>) => onChange({ ...filter, ...patch });
  const [key, setKey] = useState(filter.teamId ?? "");
  useEffect(() => setKey(filter.teamId ?? ""), [filter.teamId]);
  const typed = key.trim().toUpperCase();
  const valid = isJiraProjectKey(typed);
  const commit = () => {
    if (valid && typed !== filter.teamId) set({ teamId: typed });
  };
  const state = STATE_CHOICES.jira.find((choice) => choice.value === filter.state) ?? STATE_CHOICES.jira[0];
  const mine = filter.assignee?.kind === "me";

  return (
    <>
      <label className="flex h-7 items-center gap-1.5 rounded-md bg-well px-2 text-xs text-faint">
        Project
        <input
          aria-label="Jira project key"
          aria-invalid={!!typed && !valid}
          value={key}
          onChange={(e) => setKey(e.target.value.toUpperCase())}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
          }}
          placeholder="ENG"
          spellCheck={false}
          className={cn("w-20 bg-transparent font-mono text-xs text-foreground outline-none placeholder:text-faint", !!typed && !valid && "text-destructive")}
        />
      </label>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="sm" aria-label={`State: ${state.label}`} className={cn("gap-1 text-xs", filter.state !== "open" && "bg-veil-strong text-foreground")}>
            <CircleDot className="size-3.5" />
            {state.label}
            <ChevronDown className="text-faint" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          <DropdownMenuRadioGroup value={state.value} onValueChange={(value) => set({ state: value })}>
            {STATE_CHOICES.jira.map((choice) => (
              <DropdownMenuRadioItem key={choice.value} value={choice.value}>
                {choice.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <Button variant="ghost" size="sm" aria-pressed={mine} className={cn("gap-1 text-xs", mine && "bg-veil-strong text-foreground")} onClick={() => set({ assignee: mine ? null : { kind: "me" } })}>
        {mine ? <Check className="size-3.5" /> : <UserRound className="size-3.5" />}
        Assigned to me
      </Button>
    </>
  );
}
