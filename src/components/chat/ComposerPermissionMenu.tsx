import type { ReactNode } from "react";
import { ChevronDown, Eye, FilePen, Lock, Shield, ShieldAlert } from "@/icons";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  MenuShortcut,
} from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { cn } from "@/lib/cn";
import { BYPASS_MODE, PERMISSION_MODES, modeIsUnguarded, pickerMode } from "@/lib/models";

function modeIcon(modeId: string | null | undefined, unguarded: boolean) {
  if (unguarded || modeId === BYPASS_MODE) return ShieldAlert;
  switch (modeId) {
    case "plan":
      return Eye;
    case "manual":
      return Lock;
    case "acceptEdits":
      return FilePen;
    case "auto":
      return Shield;
    default:
      return Lock;
  }
}

export interface ComposerPermissionMenuProps {
  /** Picker mode id currently in force (`plan` | `manual` | `auto` | `acceptEdits` | `bypassPermissions`), or null/undefined if unrecognized. */
  picked?: string | null;
  /** Raw mode string reported by the agent (used when `picked` is null/undefined). */
  reported?: string;
  /** Human-readable label of the current mode. */
  label: string;
  /** Mode currently being switched to (mid-turn), if any. */
  requested?: string | null;
  /** Reason the permission mode cannot be changed right now. */
  lockReason?: string | null;
  /** Disabled state (e.g., while creating a session). */
  disabled?: boolean;
  /** Dropdown header label ("Local Permissions", "Remote Permissions", "Cloud Permissions", etc.). */
  heading?: string;
  /** Optional default mode from user settings; displays a quiet "From settings" tag beside that option. */
  settingsMode?: string | null;
  /** Optional hint shown under Full access when the target host restricts it (e.g. Claude Code running as root). */
  bypassHint?: string | null;
  /** Optional keyboard shortcut to display beside Plan. */
  planShortcut?: string[];
  /** Optional footer content (e.g., microphone selector separator + submenu). */
  footer?: ReactNode;
  /** Called whenever the user picks a permission mode. */
  onChoose: (mode: string) => void;
  /** Optional callback when the menu opens or closes. */
  onOpenChange?: (open: boolean) => void;
  /** Override test ID (defaults to `"permission-mode"`). */
  testId?: string;
}

/**
 * Unified permission-mode dropdown pill shared by the active chat composer and
 * the New Session composer across Local, Paired Machines, BYOC, and Cloud VMs.
 */
export function ComposerPermissionMenu({
  picked,
  reported,
  label,
  requested = null,
  lockReason = null,
  disabled = false,
  heading = "Permissions",
  settingsMode = null,
  bypassHint = null,
  planShortcut,
  footer,
  onChoose,
  onOpenChange,
  testId = "permission-mode",
}: ComposerPermissionMenuProps) {
  const menu = useRowMenu({ onOpenChange });
  const activeId = picked || reported || "";
  const effectiveId = requested || activeId;
  const triggerBypass = modeIsUnguarded(activeId);
  const bypassActive = modeIsUnguarded(effectiveId);
  const planActive = activeId === "plan";
  const TriggerIcon = modeIcon(picked, triggerBypass);
  const short = (picked && pickerMode(picked)?.label) || label;
  const currentValue = picked ?? reported ?? "";
  const isDisabled = disabled || !!lockReason;
  const ariaLabel = lockReason ? `Permission mode: ${lockReason}` : `Permission mode: ${label}`;

  return (
    <DropdownMenu {...menu.root}>
      <DropdownMenuTrigger asChild {...menu.trigger} disabled={isDisabled}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={isDisabled}
          title={lockReason ?? `Permission mode: ${label}`}
          aria-label={ariaLabel}
          data-testid={testId}
          data-mode={effectiveId}
          data-plan-active={planActive ? "true" : "false"}
          data-bypass-active={bypassActive ? "true" : "false"}
          className={cn(
            "h-8 shrink-0 gap-1.5 border px-2",
            planActive
              ? "border-info/35 bg-info/10 text-info hover:bg-info/15 hover:text-info"
              : triggerBypass
                ? "border-transparent text-foreground/90 hover:bg-(--control) hover:text-foreground"
                : "border-transparent text-muted-foreground hover:bg-(--control) hover:text-foreground",
          )}
        >
          <TriggerIcon
            data-testid={`${testId}-icon`}
            className={cn(
              "size-3.5 shrink-0",
              triggerBypass ? "text-warning" : planActive ? "text-info" : undefined,
            )}
            aria-hidden
          />
          <span className="max-w-32 truncate" data-testid={`${testId}-label`}>
            {short}
          </span>
          <ChevronDown
            className={cn("size-3 shrink-0", planActive ? "text-info/75" : "text-faint")}
            aria-hidden
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        side="top"
        sideOffset={8}
        className="w-[292px] max-w-[calc(100vw-1rem)] p-1.5"
      >
        <div className="px-2.5 pb-1 pt-1.5 text-body font-medium text-muted-foreground">
          {heading}
        </div>
        <DropdownMenuRadioGroup value={currentValue} onValueChange={onChoose}>
          {!picked && reported && (
            <DropdownMenuRadioItem
              value={reported}
              className="items-start gap-2.5 whitespace-normal py-2 pr-8"
              data-testid="permission-mode-reported"
            >
              <Lock className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-body font-medium text-foreground">{label}</span>
                <span className="text-support leading-snug text-faint">Set in the terminal.</span>
              </span>
            </DropdownMenuRadioItem>
          )}
          {PERMISSION_MODES.map((m) => {
            const RowIcon = modeIcon(m.id, m.id === BYPASS_MODE);
            const fromSettings = settingsMode === m.id;
            return (
              <DropdownMenuRadioItem
                key={m.id}
                value={m.id}
                className="items-start gap-2.5 whitespace-normal py-2 pr-8"
                data-testid={`permission-option-${m.id}`}
              >
                <RowIcon
                  className={cn(
                    "mt-0.5 size-4 shrink-0",
                    m.id === BYPASS_MODE
                      ? "text-warning"
                      : m.id === "plan"
                        ? "text-info"
                        : "text-muted-foreground",
                  )}
                  aria-hidden
                />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex flex-wrap items-center gap-1.5 text-body font-medium text-foreground">
                    <span>{m.label}</span>
                    {fromSettings && (
                      <span className="rounded-[6px] bg-veil-raised px-1.5 py-0.5 text-support font-normal text-muted-foreground">
                        From settings
                      </span>
                    )}
                    {m.id === requested && (
                      <span className="text-support font-normal text-faint">switching…</span>
                    )}
                    {m.id === "plan" && planShortcut && planShortcut.length > 0 && (
                      <MenuShortcut keys={planShortcut} />
                    )}
                  </span>
                  {m.hint && <span className="text-support leading-snug text-muted-foreground">{m.hint}</span>}
                  {m.id === BYPASS_MODE && bypassHint && (
                    <span
                      data-testid="permission-option-bypass-root-hint"
                      className="text-support leading-snug text-warning"
                    >
                      {bypassHint}
                    </span>
                  )}
                </span>
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
        {footer}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
