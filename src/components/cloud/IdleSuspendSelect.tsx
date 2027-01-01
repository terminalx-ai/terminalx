import { OnyxSelect } from "@/components/ui/select";
import { idleSuspendCapNote, idleSuspendLabel } from "@/lib/idleSuspend";

/**
 * "Stop when idle" for a new workspace (PRO-410): each window the provider
 * offers under the organization's cap, then Never, with the cap explained
 * when it takes Never away. `choices` come from setup, already ordered.
 */
export function IdleSuspendSelect({
  choices,
  value,
  cap,
  disabled,
  onChange,
  testId = "idle-suspend-select",
}: {
  choices: readonly number[];
  value: number;
  cap: number | null | undefined;
  disabled?: boolean;
  onChange: (minutes: number) => void;
  testId?: string;
}) {
  const note = idleSuspendCapNote(cap, choices);
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <div className="flex items-center justify-between gap-2 text-body">
        <span>Stop when idle</span>
        <OnyxSelect
          aria-label="Stop when idle"
          variant="pill"
          className="h-8 min-w-28 px-3 text-body text-foreground"
          value={String(value)}
          disabled={disabled}
          data-testid={testId}
          onValueChange={(next) => onChange(Number(next))}
          options={choices.map((minutes) => ({
            value: String(minutes),
            label: idleSuspendLabel(minutes),
          }))}
        />
      </div>
      {note && (
        <span className="text-support text-muted-foreground" data-testid={`${testId}-cap`}>
          {note}
        </span>
      )}
    </span>
  );
}
