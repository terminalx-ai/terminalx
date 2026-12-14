import { ChevronDown } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { cn } from "@/lib/cn";
import { AgentModelMenu } from "./AgentModelMenu";
import { useFormAgentPicker, type FormAgentPickerInput } from "./useFormAgentPicker";

/**
 * A form field that opens the shared model picker over a plain
 * `{agent, model, effort}` value: one field for what a form used to ask in two
 * or three selects. It reads as the agent, the model and the effort.
 */
export function AgentModelField({
  testIdPrefix,
  disabled = false,
  label = "Agent and model",
  className,
  ...input
}: Omit<FormAgentPickerInput, "onPicked"> & {
  testIdPrefix: string;
  disabled?: boolean;
  /** The field's accessible name. */
  label?: string;
  className?: string;
}) {
  const menu = useRowMenu({ onOpenChange: (open) => { if (!open) picker.resetQuery(); } });
  const picker = useFormAgentPicker({ ...input, onPicked: () => menu.setOpen(false) });
  const { agent, model, effort } = picker.parts;
  const dot = <span aria-hidden className="shrink-0 text-faint">·</span>;
  return (
    <DropdownMenu {...menu.root}>
      <DropdownMenuTrigger asChild {...menu.trigger}>
        <button
          type="button"
          disabled={disabled}
          aria-label={`${label}: ${[agent, model, effort].filter(Boolean).join(", ")}`}
          data-testid={testIdPrefix}
          className={cn(
            "flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-xl border border-hairline bg-well px-3 text-xs text-foreground outline-none transition-colors hover:border-hairline-strong focus-visible:border-ring/50 focus-visible:ring-2 focus-visible:ring-ring/20 disabled:opacity-60 data-[state=open]:border-hairline-strong",
            className,
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <span title="Agent" className="flex min-w-0 shrink items-center gap-1.5">
              {input.value.agent && <AgentMark id={input.value.agent.trim().toLowerCase()} className="size-3.5 shrink-0" decorative brand />}
              <span className="truncate">{agent}</span>
            </span>
            {dot}
            <span title="Model" className="min-w-0 truncate">{model}</span>
            {effort && <>{dot}<span title="Effort" className="shrink-0 text-muted-foreground">{effort}</span></>}
          </span>
          <ChevronDown aria-hidden className="size-3.5 shrink-0 text-faint" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[min(28rem,var(--radix-dropdown-menu-content-available-height))] min-w-[var(--radix-dropdown-menu-trigger-width)] max-w-[22rem] overflow-y-auto overscroll-contain scrollbar-thin">
        <AgentModelMenu {...picker.menu} disabled={disabled} testIdPrefix={testIdPrefix} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
