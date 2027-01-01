import { Copy, EllipsisVertical, ExternalLink, RefreshCw, Trash2 } from "@/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/menu";
import { setFileWrap, useDiffOptions, type DiffMode } from "@/lib/diffOptions";
import { setPrefs } from "@/lib/prefs";
import { WithTooltip } from "@/components/ui/tooltip";

const item = "h-8 gap-2.5 px-2.5 text-dense [&_svg]:size-3.5";

/**
 * The diff's ⋮ View options (design 05.05): unified or side by side, hide whitespace changes and wrap
 * lines, all app-wide so the next diff opens the same way, then what can be
 * done with the file. Wrap shows what this file does; changing it sets the
 * default and drops any override this file had.
 */
export function DiffViewOptionsMenu({ fileKey, onCopy, onDiscard, discardLabel, openExternal, onRefresh, layout = true }: {
  fileKey?: string;
  /** Absent while there is nothing to copy (loading, media, too large). */
  onCopy?: () => void;
  onDiscard?: () => void;
  onRefresh?: () => void;
  /** False where nothing is drawn as a diff now (a rendered image, the whole file). */
  layout?: boolean;
  discardLabel?: string;
  /** Open the file at the active diff line in the default external app (PRO-247, design 05.05). */
  openExternal?: { label: string; shortcut?: string; onSelect: () => void };
}) {
  const { mode, hideWhitespace, wrap } = useDiffOptions(fileKey);
  return <DropdownMenu modal={false}>
    <WithTooltip label="View options">
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-xs" aria-label="View options" className="data-[state=open]:bg-veil-strong data-[state=open]:text-foreground">
          <EllipsisVertical />
        </Button>
      </DropdownMenuTrigger>
    </WithTooltip>
    <DropdownMenuContent align="end" className="w-[262px]" data-testid="diff-view-options">
      {layout && <>
        <DropdownMenuRadioGroup value={mode} onValueChange={(next) => setPrefs({ diffMode: next as DiffMode })}>
          <DropdownMenuRadioItem value="unified">Unified</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="split">Side by side</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
      </>}
      <DropdownMenuCheckboxItem indicator="box" className={item} checked={hideWhitespace} onSelect={(e) => e.preventDefault()}
        onCheckedChange={(on) => setPrefs({ diffHideWhitespace: on })}>Hide whitespace changes</DropdownMenuCheckboxItem>
      <DropdownMenuCheckboxItem indicator="box" className={item} checked={wrap} onSelect={(e) => e.preventDefault()}
        onCheckedChange={(on) => { setPrefs({ diffWrap: on }); if (fileKey) setFileWrap(fileKey, undefined); }}>Wrap lines</DropdownMenuCheckboxItem>
      {(openExternal || onCopy || onDiscard || onRefresh) && <DropdownMenuSeparator />}
      {openExternal && (
        <DropdownMenuItem className={item} onSelect={openExternal.onSelect} data-testid="diff-view-option-open-external">
          <ExternalLink />
          <span className="min-w-0 flex-1 truncate">{openExternal.label}</span>
          {openExternal.shortcut && <span aria-hidden className="shrink-0 font-sans text-support text-faint">{openExternal.shortcut}</span>}
        </DropdownMenuItem>
      )}
      {onRefresh && <DropdownMenuItem className={item} onSelect={onRefresh}><RefreshCw /> Read again</DropdownMenuItem>}
      {onCopy && <DropdownMenuItem className={item} onSelect={onCopy}><Copy /> Copy file contents</DropdownMenuItem>}
      {onDiscard && <DropdownMenuItem className={item} destructive onSelect={onDiscard} aria-label={discardLabel}><Trash2 /> Discard changes…</DropdownMenuItem>}
    </DropdownMenuContent>
  </DropdownMenu>;
}
