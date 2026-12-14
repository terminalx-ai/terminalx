import { ChevronDown, ShieldCheck, TriangleAlert } from "@/icons";
import { AgentMark } from "@/components/AgentMark";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { cn } from "@/lib/cn";
import { BYPASS_MODE, EFFORT_LABEL, PERMISSION_MODES, modeIsUnguarded, modeLabel, runningModelName } from "@/lib/models";
import type { useSessionAgent } from "@/lib/useSessionAgent";
import { AgentModelMenu } from "@/components/chat/AgentModelMenu";
import { useSessionAgentPicker } from "./useSessionAgentPicker";

/**
 * Agent, model, effort and permissions behind one quiet button: `Opus 5.5
 * High · Ask every time`. The menu holds agent, model, effort and permissions in submenus. The mode is always on the button, so
 * what the agent may do unasked is never a menu away (PRO-162); Bypass is
 * marked as a warning and Plan in the composer's plan colour.
 *
 * With `split`, as the new-session box shows them: two chips, the model and
 * effort on one and the permission mode on its own, each with its own menu.
 */
export function AgentMenu({ selection, disabled = false, split = false, onSetup }: {
  selection: ReturnType<typeof useSessionAgent>;
  disabled?: boolean;
  split?: boolean;
  /** New Session (#1064): an agent this Mac knows is missing or signed out can be picked to set it up, here rather than in a card per agent. */
  onSetup?: (id: string) => void;
}) {
  const { harness, refreshModels, model, effort, mode, selectMode, unavailableModel, account } = selection;
  const menu = useRowMenu({ onOpenChange: (open) => {
    if (open) void refreshModels();
    else pickerMenu.picker.setQuery("");
  } });
  // The one picker (P8): an issue start is a launch form, so a pick only changes what it starts with.
  const pickerMenu = useSessionAgentPicker({ selection, context: "dialog", onSetup, onPicked: () => menu.root.onOpenChange(false) });
  const modeMenu = useRowMenu();
  const modelText = unavailableModel ? `Unavailable: ${unavailableModel}` : (model ? runningModelName(model) : (harness?.name ?? "Agent"));
  const effortText = effort ? (EFFORT_LABEL[effort] ?? effort) : null;
  const permission = PERMISSION_MODES.find((m) => m.id === mode);
  const modeText = permission?.label ?? mode;
  const bypass = modeIsUnguarded(mode);

  const modeTone = bypass ? "text-warning" : mode === "plan" ? "text-info" : "text-muted-foreground";
  const modeHint = bypass ? "The agent runs commands and edits files without asking" : permission?.hint;
  const permissions = (
    <DropdownMenuRadioGroup value={mode} onValueChange={selectMode}>
      {PERMISSION_MODES.map((m) => (
        <DropdownMenuRadioItem key={m.id} value={m.id} className="flex-col items-start gap-0">
          <span>{m.label}</span>
          <span className="text-2xs text-faint">{m.hint}</span>
        </DropdownMenuRadioItem>
      ))}
    </DropdownMenuRadioGroup>
  );

  return (
    <>
    <DropdownMenu {...menu.root}>
      <DropdownMenuTrigger asChild {...menu.trigger}>
        <button
          type="button"
          disabled={disabled}
          data-testid="agent-menu"
          aria-label={`${modelText}${effortText ? ` ${effortText}` : ""}${account ? ` on ${account.label}` : ""}${split ? "" : `, ${modeText}`}`}
          title={`${harness?.name ?? "Agent"}${account ? ` · ${account.label}` : ""} · ${modeText}`}
          className={cn("flex h-7 min-w-0 items-center gap-1.5 rounded-md px-2 text-foreground transition-colors hover:bg-veil-raised disabled:opacity-50", split ? "text-xs" : "text-xs")}
        >
          {harness && <AgentMark id={harness.id} className={split ? "size-[13px]" : "size-3.5"} decorative brand />}
          <span className={cn("truncate", split && "font-medium")} data-testid="agent-model">{modelText}</span>
          {effortText && <span className="shrink-0 text-muted-foreground" data-testid="agent-effort">{effortText}</span>}
          {account && <span className="min-w-0 max-w-[9rem] truncate text-xs text-muted-foreground" data-testid="agent-account">{account.label}</span>}
          {!split && (
            <span data-testid="agent-mode" className={cn("flex shrink-0 items-center gap-1 text-xs", modeTone)} title={modeHint}>
              <span aria-hidden className="text-faint">·</span>
              {bypass && <TriangleAlert className="size-3" aria-hidden />}
              {bypass ? modeLabel(BYPASS_MODE) : modeText}
            </span>
          )}
          <ChevronDown className={cn("shrink-0 text-faint", split ? "size-3" : "size-3.5")} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-h-[min(28rem,var(--radix-dropdown-menu-content-available-height))] min-w-[15rem] max-w-[20rem] overflow-y-auto overscroll-contain scrollbar-thin">
        <AgentModelMenu
          {...pickerMenu}
          testIdPrefix="agent-menu"
          extra={!split ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <span className="flex-1">Permissions</span>
                  <span className="ml-auto pl-3 text-xs text-faint">{permission?.label ?? mode}</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent className="min-w-[14rem]">{permissions}</DropdownMenuSubContent>
              </DropdownMenuSub>
            </>
          ) : null}
        />
      </DropdownMenuContent>
    </DropdownMenu>
    {split && (
      <DropdownMenu {...modeMenu.root}>
        <DropdownMenuTrigger asChild {...modeMenu.trigger}>
          <button
            type="button"
            disabled={disabled}
            data-testid="agent-mode"
            aria-label={`Permissions: ${modeText}`}
            title={modeHint}
            className={cn("flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-xs transition-colors hover:bg-veil-raised disabled:opacity-50", modeTone)}
          >
            {bypass ? <TriangleAlert className="size-[13px]" aria-hidden /> : <ShieldCheck className="size-[13px]" aria-hidden />}
            {bypass ? modeLabel(BYPASS_MODE) : modeText}
            <ChevronDown className="size-3 text-faint" aria-hidden />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-[14rem]">
          <DropdownMenuLabel>Permissions</DropdownMenuLabel>
          {permissions}
        </DropdownMenuContent>
      </DropdownMenu>
    )}
    </>
  );
}
