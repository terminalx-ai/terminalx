import { cn } from "@/lib/cn";
import { bindingText, holdCode, physicalCode } from "@/lib/shortcuts";

/** One keycap for a whole chord, ⇧⌘] (design 09.13, PRO-377). */
export const KEYCAP = "inline-flex h-5 items-center rounded-[5px] border border-hairline bg-well px-1.5 font-mono text-code leading-none text-foreground/85";

/** The keys of one binding as a single keycap; a held key reads "Hold" before it. */
export function ChordCap({ binding, className }: { binding: string; className?: string }) {
  const physical = physicalCode(binding);
  return (
    <span
      className="flex items-center gap-1"
      data-physical-key={physical ?? undefined}
      title={physical ? `Physical key (${physical}) — same position on every keyboard layout` : undefined}
    >
      {holdCode(binding) != null && <span className="text-support text-faint">Hold</span>}
      <kbd className={cn(KEYCAP, className)}>{bindingText(binding)}</kbd>
    </span>
  );
}

/** Settings → Shortcuts: a group's title above its rows. */
export const SHORTCUT_GROUP_TITLE = "mb-2 text-body font-medium text-foreground";
export const SHORTCUT_CARD = "tx-setting-rows -mx-4 flex flex-col divide-y divide-hairline";
