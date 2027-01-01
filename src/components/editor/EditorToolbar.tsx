import { revealInFileManager } from "@/lib/platform";
import { joinKeycaps } from "@/lib/shortcuts";
import { Code, Copy, Download, EllipsisVertical, Eye, FolderOpen } from "@/icons";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/controls";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  MenuShortcut,
} from "@/components/ui/menu";
import type { ViewMode } from "@/lib/editors";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { FileCrumb, FileStatusBadge, type FileChange } from "./FileCrumb";
import { WithTooltip } from "@/components/ui/tooltip";

/**
 * The file tab's View options (PRO-297): how the source view is drawn, and
 * the file's contents taken elsewhere. Wrap and whitespace are app-wide
 * choices, so the next file opens the same way.
 */
export function ViewOptionsMenu({ copyKeys, onCopy, onDownload, onReveal, disabled }: {
  copyKeys: string[];
  onCopy: () => void;
  onDownload: () => void;
  /** Absent for a file that is not on this computer. */
  onReveal?: () => void;
  disabled: boolean;
}) {
  const { editorWrap, editorShowWhitespace } = usePrefs();
  return (
    <DropdownMenu modal={false}>
      <WithTooltip label="View options">
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-xs" aria-label="View options" className="data-[state=open]:bg-veil-strong data-[state=open]:text-foreground">
            <EllipsisVertical />
          </Button>
        </DropdownMenuTrigger>
      </WithTooltip>
      <DropdownMenuContent align="end" className="w-[262px]" data-testid="view-options-menu">
        <DropdownMenuLabel className="px-2.5 pt-2 pb-1">View options</DropdownMenuLabel>
        <DropdownMenuCheckboxItem checked={editorWrap} onCheckedChange={(on) => setPrefs({ editorWrap: on })} onSelect={(e) => e.preventDefault()} indicator="box" className="h-8 gap-2.5 px-2.5 text-body">
          Wrap lines
        </DropdownMenuCheckboxItem>
        <DropdownMenuCheckboxItem checked={editorShowWhitespace} onCheckedChange={(on) => setPrefs({ editorShowWhitespace: on })} onSelect={(e) => e.preventDefault()} indicator="box" className="h-8 gap-2.5 px-2.5 text-body">
          Show whitespace
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem disabled={disabled} onSelect={onCopy} className="h-8 gap-2.5 px-2.5 text-body [&_svg]:size-3.5">
          <Copy />
          Copy file contents
          {copyKeys.length > 0 && <MenuShortcut keys={copyKeys} />}
        </DropdownMenuItem>
        <DropdownMenuItem disabled={disabled} onSelect={onDownload} className="h-8 gap-2.5 px-2.5 text-body [&_svg]:size-3.5">
          <Download />
          Download
        </DropdownMenuItem>
        {onReveal && <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={onReveal} className="h-8 gap-2.5 px-2.5 text-body [&_svg]:size-3.5">
            <FolderOpen />
            {revealInFileManager}
          </DropdownMenuItem>
        </>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function EditorToolbar({ path, relativePath, change = null, markdown, viewMode, onViewModeChange, cloud, readOnly, dirty, truncated, encoding, saveDisabled, saveKeys, onSave, copyKeys, contentsDisabled, onCopy, onDownload }: {
  path: string;
  relativePath: string;
  /** The file's uncommitted change, for its status badge; none for an unchanged file. */
  change?: FileChange | null;
  markdown: boolean;
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  cloud?: boolean;
  readOnly: boolean;
  dirty: boolean;
  truncated: boolean;
  /** Named when it is not UTF-8. */
  encoding?: string;
  saveDisabled: boolean;
  saveKeys: string[];
  onSave: () => void;
  copyKeys: string[];
  /** Nothing to copy or download yet (loading, binary, offline). */
  contentsDisabled: boolean;
  onCopy: () => void;
  onDownload: () => void;
}) {
  const reveal = () => void revealItemInDir(path).catch(() => {});
  const notes = [truncated && "first 4 MB shown", encoding, cloud && "cloud VM", readOnly && "read-only", dirty && "unsaved"].filter((note): note is string => typeof note === "string");
  return (
    <div className="@container/editor-toolbar h-9 shrink-0" data-testid="editor-toolbar">
      {/* Below the minimum icon width, scroll instead of crushing or overlapping controls. */}
      <div className="flex h-full items-center gap-1.5 overflow-x-auto px-2.5 @max-[220px]/editor-toolbar:gap-0.5 @max-[220px]/editor-toolbar:px-1 text-body scrollbar-thin">
        <span className="flex min-w-0 flex-1 items-center gap-1.5">
          <FileCrumb path={path} relativePath={relativePath} />
          <FileStatusBadge change={change} />
        </span>
        <span className="ml-auto flex shrink-0 items-center gap-1 @max-[220px]/editor-toolbar:gap-0.5">
          {notes.length > 0 && (
            <span title={notes.join(" · ")} aria-label={notes.join(" · ")} className="text-faint" data-testid="editor-notes">
              <span className="hidden max-w-20 truncate @min-[290px]/editor-toolbar:block @min-[520px]/editor-toolbar:max-w-48">{notes.map((note, index) => <span key={note}>{index > 0 && " · "}<span className={note === "first 4 MB shown" ? "text-warning" : undefined}>{note}</span></span>)}</span>
              <span aria-hidden className="block size-1.5 rounded-full bg-current @min-[290px]/editor-toolbar:hidden" />
              {cloud && <span className="sr-only" data-testid="editor-cloud-file">cloud VM</span>}
            </span>
          )}
          {markdown && (
            <Segmented<ViewMode>
              aria-label="View"
              value={viewMode}
              onChange={onViewModeChange}
              options={[
                { value: "preview", "aria-label": "Preview", title: "Preview", label: <><Eye aria-hidden className="size-3.5 @min-[360px]/editor-toolbar:hidden" /><span className="hidden @min-[360px]/editor-toolbar:inline">Preview</span></> },
                { value: "source", "aria-label": "Source", title: "Source", label: <><Code aria-hidden className="size-3.5 @min-[360px]/editor-toolbar:hidden" /><span className="hidden @min-[360px]/editor-toolbar:inline">Source</span></> },
              ]}
            />
          )}
          <ViewOptionsMenu copyKeys={copyKeys} onCopy={onCopy} onDownload={onDownload} onReveal={cloud ? undefined : reveal} disabled={contentsDisabled} />
          {/* There only while there is something to save. */}
          {!saveDisabled && <Button variant="secondary" size="xs" className="@max-[220px]/editor-toolbar:px-1" onClick={onSave} aria-label="Save" title={`Save ${joinKeycaps(saveKeys)}`}>Save</Button>}
        </span>
      </div>
    </div>
  );
}
