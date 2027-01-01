import { ChevronDown, Cloud, Laptop } from "@/icons";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { cn } from "@/lib/cn";
import {
  baseLocalHarness,
  cloudHarnessForLocal,
  isVendorCloudHarness,
  vendorCloudOptionDescription,
} from "@/lib/vendorCloud";

export interface RunLocationPickerProps {
  /** Active harness id (`claude`, `codex`, `claude-cloud`, or `codex-cloud`). */
  harness: string;
  /** Disable switching while a session is locked or read-only. */
  disabled?: boolean;
  /** Optional tooltip reason when disabled. */
  lockReason?: string | null;
  /** Called with the target harness id (`claude` ↔ `claude-cloud`, `codex` ↔ `codex-cloud`). */
  onChange: (targetHarness: string) => void;
  /** Override test ID (defaults to `"run-location-picker"`). */
  testId?: string;
}

/**
 * Compact Local / Cloud execution selector for Claude Code and Codex composers.
 *
 * Choosing Cloud runs the conversation on the vendor's hosted cloud using the
 * user's existing subscription sign-in; choosing Local returns execution to
 * this workspace.
 */
export function RunLocationPicker({
  harness,
  disabled = false,
  lockReason = null,
  onChange,
  testId = "run-location-picker",
}: RunLocationPickerProps) {
  const menu = useRowMenu();
  const inCloud = isVendorCloudHarness(harness);
  const localHarness = baseLocalHarness(harness);
  const cloudHarness = cloudHarnessForLocal(localHarness);
  if (!cloudHarness) return null;

  const currentLabel = inCloud ? "Cloud" : "Local";
  const TriggerIcon = inCloud ? Cloud : Laptop;
  const isDisabled = disabled || !!lockReason;
  const currentValue = inCloud ? cloudHarness : localHarness;
  const ariaLabel = lockReason
    ? `Where this chat runs: ${lockReason}`
    : `Where this chat runs: ${currentLabel}`;

  const choices = [
    {
      value: localHarness,
      label: "Local",
      icon: Laptop,
      description: "Works on the files in this workspace.",
    },
    {
      value: cloudHarness,
      label: "Cloud",
      icon: Cloud,
      description: vendorCloudOptionDescription(cloudHarness),
    },
  ];

  return (
    <DropdownMenu {...menu.root}>
      <DropdownMenuTrigger asChild {...menu.trigger} disabled={isDisabled}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={isDisabled}
          title={lockReason ?? `Where this chat runs: ${currentLabel}`}
          aria-label={ariaLabel}
          data-testid={testId}
          data-run-location={inCloud ? "cloud" : "local"}
          className={cn(
            "h-7 shrink-0 gap-1.5 rounded-full border px-2 text-dense transition-colors",
            inCloud
              ? "border-accent/35 bg-accent/10 text-foreground hover:bg-accent/15"
              : "border-transparent text-muted-foreground hover:bg-veil-raised hover:text-foreground",
          )}
        >
          <TriggerIcon
            className={cn("size-3.5 shrink-0", inCloud ? "text-accent" : undefined)}
            aria-hidden
          />
          <span className="truncate" data-testid={`${testId}-label`}>
            {currentLabel}
          </span>
          <ChevronDown
            className={cn("size-3 shrink-0", inCloud ? "text-accent/80" : "text-faint")}
            aria-hidden
          />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        side="top"
        sideOffset={8}
        className="w-[292px] max-w-[calc(100vw-1rem)] rounded-2xl border-border/80 p-1.5 shadow-2xl"
      >
        <div className="px-2.5 pb-1 pt-1.5 text-body font-medium text-muted-foreground">
          Where this chat runs
        </div>
        <DropdownMenuRadioGroup
          value={currentValue}
          onValueChange={(next) => {
            if (next !== currentValue) onChange(next);
          }}
        >
          {choices.map((choice) => {
            const RowIcon = choice.icon;
            return (
              <DropdownMenuRadioItem
                key={choice.value}
                value={choice.value}
                className="items-start gap-2.5 whitespace-normal py-2 pr-8"
                data-testid={`${testId}-option-${choice.value === cloudHarness ? "cloud" : "local"}`}
              >
                <RowIcon
                  className={cn(
                    "mt-0.5 size-4 shrink-0",
                    choice.value === cloudHarness ? "text-accent" : "text-muted-foreground",
                  )}
                  aria-hidden
                />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-body font-medium text-foreground">{choice.label}</span>
                  <span className="text-support leading-snug text-faint">{choice.description}</span>
                </span>
              </DropdownMenuRadioItem>
            );
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
