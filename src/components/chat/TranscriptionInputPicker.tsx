import { useEffect, useRef } from "react";
import { ChevronDown, Mic } from "@/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/menu";
import { useRowMenu } from "@/components/ui/useRowMenu";
import { useDictation } from "@/lib/dictation";
import { refreshTranscriptionInputs, selectTranscriptionInput, useTranscriptionInput } from "@/lib/transcriptionInput";

/** The saved input, what it is called on a control, and why, for either way of choosing it. */
function useInputChoice() {
  const input = useTranscriptionInput();
  const { phase } = useDictation();
  const busy = phase !== "idle" || input.saving;
  const missing = input.selected !== null && input.inputs !== null && !input.inputs.some((device) => device.id === input.selected);
  const noInputs = input.inputs?.length === 0;
  const noDefault = input.inputs !== null && !input.inputs.some((device) => device.isDefault);
  const needsDefault = input.selected === null || missing;
  // This is a preference, not live capture telemetry. Devices may disconnect
  // after enumeration, so do not claim the saved device is actively recording.
  let label = input.loaded ? input.selected ?? "System default" : "Input unknown";
  if (input.loaded) {
    if (noInputs) label = "No audio inputs";
    else if (needsDefault && noDefault) label = "No default input";
    else if (missing) label = "System default · fallback";
    else if (phase !== "idle") label = `Preferred: ${input.selected ?? "System default"}`;
  }
  let detail = `Preferred input: ${input.selected ?? "System default"}. If unavailable when recording starts, the system default is used.`;
  if (!input.loaded) detail = "Could not read the saved audio input. Open to retry.";
  else if (missing) {
    const fallback = noInputs ? "No microphone is available."
      : noDefault ? "No system default microphone is available."
      : "The next recording will use the system default if available.";
    detail = `${input.selected} is unavailable. ${fallback}`;
  } else if (needsDefault && noDefault) {
    detail = "No system default microphone is available. Choose an available input.";
  }
  return { input, busy, missing, noInputs, noDefault, needsDefault, label, detail };
}

type InputChoice = ReturnType<typeof useInputChoice>;

/** The inputs to choose from, and what stands in the way of recording, inside a menu. */
function InputChoices({ choice, onPicked }: { choice: InputChoice; onPicked: () => void }) {
  const { input, busy, missing, noInputs, noDefault, needsDefault, detail } = choice;
  return (
    <>
      <p className="px-2 py-1.5 text-support text-muted-foreground">Audio input for the next recording</p>
      <DropdownMenuRadioGroup value={input.loaded ? input.selected ?? "" : undefined} onValueChange={(value) => {
        onPicked();
        if (!busy) void selectTranscriptionInput(value || null);
      }}>
        <DropdownMenuRadioItem value="">System default</DropdownMenuRadioItem>
        {missing && <DropdownMenuRadioItem value={input.selected!} disabled className="whitespace-normal break-words">
          {input.selected} · unavailable
        </DropdownMenuRadioItem>}
        {input.inputs?.map((device) => (
          <DropdownMenuRadioItem key={device.id} value={device.id} className="whitespace-normal break-words">
            <span className="min-w-0 break-words">{device.name}{device.isDefault && <span className="text-faint"> · default</span>}</span>
          </DropdownMenuRadioItem>
        ))}
      </DropdownMenuRadioGroup>
      {input.loading && <p role="status" className="px-2 py-1.5 text-support text-muted-foreground">Looking for audio inputs…</p>}
      {noInputs && <p role="status" className="px-2 py-1.5 text-support text-muted-foreground">No audio inputs available. Connect a microphone and reopen this picker.</p>}
      {!missing && !noInputs && needsDefault && noDefault && <p role="status" className="px-2 py-1.5 text-support text-muted-foreground">{detail}</p>}
      {missing && <p role="status" className="px-2 py-1.5 text-support text-muted-foreground">{detail} Your saved preference is unchanged.</p>}
      {input.error && <p role="alert" className="px-2 py-1.5 text-body text-destructive">{input.error} Reopen to retry.</p>}
    </>
  );
}

/**
 * The microphone as a submenu of another menu (the composer's options): its
 * row names the saved input, and opening it reads the inputs again.
 */
export function TranscriptionInputSubmenu() {
  const choice = useInputChoice();
  const { busy, label, detail } = choice;
  return (
    <DropdownMenuSub onOpenChange={(next) => { if (next && !busy) void refreshTranscriptionInputs(); }}>
      <DropdownMenuSubTrigger
        disabled={busy}
        aria-label={`Transcription audio input: ${label}`}
        title={busy ? `${detail} Device changes are disabled until recording and saving finish.` : detail}
      >
        <Mic /> Microphone
        <span className="ml-auto max-w-36 truncate pl-3 text-faint">{label}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="max-h-[min(18rem,var(--radix-dropdown-menu-content-available-height))] w-72 max-w-[calc(100vw-2rem)]">
        <InputChoices choice={choice} onPicked={() => {}} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

export function TranscriptionInputPicker({ compact = false }: { compact?: boolean }) {
  const choice = useInputChoice();
  const { input, busy, label, detail } = choice;
  const triggerRef = useRef<HTMLButtonElement>(null);
  // Opens on a click and an accessibility press too; the list is re-read each time it opens.
  const menu = useRowMenu({ onOpenChange: (next) => { if (next && !busy) void refreshTranscriptionInputs(); } });
  const { open, setOpen } = menu;
  useEffect(() => { if (busy) setOpen(false); }, [busy]);
  return (
    <DropdownMenu modal={!compact} open={open && !busy} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild {...menu.trigger}>
        <Button ref={triggerRef} type="button" variant={compact ? "ghost" : "outline"} size="sm"
          disabled={busy}
          aria-label={`Transcription audio input: ${label}`}
          title={busy ? `${detail} Device changes are disabled until recording and saving finish.` : detail}
          // Compact: it shrinks to its chevron and stops there (`min-w-7`), clipping its label inside its own box so nothing is drawn over the control next to it.
          className={`gap-1 ${compact ? "min-w-7 max-w-36 shrink overflow-hidden px-1.5 text-body" : "min-w-0 max-w-64"}`}>
          <span className="min-w-0 truncate">{label}</span>
          <ChevronDown className="size-3 shrink-0 text-faint" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        onFocusOutside={(event) => {
          // A non-modal compact dropdown can receive deferred close-focus back on its trigger
          // when reopened immediately after Escape; do not dismiss it for its own trigger.
          if (compact && triggerRef.current?.contains(event.target as Node)) event.preventDefault();
        }}
        className="max-h-[min(18rem,var(--radix-dropdown-menu-content-available-height))] w-72 max-w-[calc(100vw-2rem)]"
      >
        <InputChoices choice={choice} onPicked={() => setOpen(false)} />
      </DropdownMenuContent>
      {input.error && !open && <span role="alert" className="max-w-36 text-body text-destructive" title={input.error}>Input error. Reopen to retry.</span>}
    </DropdownMenu>
  );
}
