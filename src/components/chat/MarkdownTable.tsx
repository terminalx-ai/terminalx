import { useContext, useRef, useState, type ComponentProps, type ReactNode, type RefObject } from "react";
import { returnFocusAfterKeyboardOnly } from "@/lib/focusReturn";
import { Dialog as DialogPrimitive, DropdownMenu as MenuPrimitive } from "radix-ui";
import { StreamdownContext, extractTableDataFromElement, tableDataToCSV, tableDataToMarkdown, tableDataToTSV } from "streamdown";
import { ArrowsExpand, Copy, Download, X } from "@/icons";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/menu";
import { cn } from "@/lib/cn";
import { WithTooltip } from "@/components/ui/tooltip";

type Format = "Markdown" | "CSV" | "TSV";

function TableActions({ table, disabled, floating = false, children }: { table: RefObject<HTMLTableElement | null>; disabled: boolean; floating?: boolean; children?: ReactNode }) {
  const [error, setError] = useState<string>();
  async function exportTable(format: Format, download: boolean) {
    if (!table.current) return;
    try {
      const data = extractTableDataFromElement(table.current);
      const text = format === "CSV" ? tableDataToCSV(data) : format === "TSV" ? tableDataToTSV(data) : tableDataToMarkdown(data);
      if (download) {
        const blob = new Blob([text], { type: format === "CSV" ? "text/csv" : "text/markdown" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = `table.${format === "CSV" ? "csv" : "md"}`;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else {
        await navigator.clipboard.write([new ClipboardItem({
          "text/plain": new Blob([text], { type: "text/plain" }),
          "text/html": new Blob([table.current.outerHTML], { type: "text/html" }),
        })]);
      }
      setError(undefined);
    } catch {
      setError("Could not export table. Please try again.");
    }
  }
  return <div
    className={cn(
      floating
        ? [
            "absolute top-1.5 right-1.5 z-10 flex shrink-0 items-center gap-0.5 rounded-control border border-border-subtle bg-popover/95 p-0.5 shadow-sm transition-opacity duration-150",
            error
              ? "opacity-100"
              : "opacity-0 group-hover/table:opacity-100 group-focus-within/table:opacity-100 has-[[data-state=open]]:opacity-100",
          ]
        : "flex shrink-0 items-center justify-end gap-1",
    )}
    data-chat-table-toolbar
    data-floating={floating ? "true" : undefined}
  >
    {error && <span role="alert" className={cn("text-xs text-destructive", floating ? "px-1.5" : "mr-auto")}>{error}</span>}
    {([false, true] as const).map((download) => <DropdownMenu key={String(download)} modal={false}>
      <WithTooltip label={download ? "Download table" : "Copy table"}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-xs" disabled={disabled} aria-label={download ? "Download table" : "Copy table"}>
            {download ? <Download /> : <Copy />}
          </Button>
        </DropdownMenuTrigger>
      </WithTooltip>
      <MenuPrimitive.Portal>
        {/* A viewport-sized containing block lets Floating UI account for CSS
            zoom as well as escaping transcript clipping. Use an opaque surface:
            this transform also isolates backdrop filters from the transcript. */}
        <div className="pointer-events-none fixed inset-0 z-(--z-menu) transform-gpu">
          <MenuPrimitive.Content onCloseAutoFocus={returnFocusAfterKeyboardOnly} align="end" sideOffset={4} collisionPadding={12} sticky="always" className="pointer-events-auto min-w-40 max-h-[min(var(--radix-dropdown-menu-content-available-height),calc(100dvh-24px))] overflow-y-auto overscroll-contain scrollbar-thin rounded-control bg-background p-1 text-popover-foreground shadow-elevated hairline">
            {(download ? ["CSV", "Markdown"] as const : ["Markdown", "CSV", "TSV"] as const).map((format) => <DropdownMenuItem key={format} onSelect={() => { void exportTable(format, download); }}>{format}</DropdownMenuItem>)}
          </MenuPrimitive.Content>
        </div>
      </MenuPrimitive.Portal>
    </DropdownMenu>)}
    {children}
  </div>;
}

/** Portal both menus and the viewer out of clipped/contained transcript rows.
 * Keep Streamdown's serializers so exported cell data stays identical. */
export function MarkdownTable({ children, node: _node, className, ...props }: ComponentProps<"table"> & { node?: unknown }) {
  const { isAnimating } = useContext(StreamdownContext);
  const inline = useRef<HTMLTableElement>(null);
  const expanded = useRef<HTMLTableElement>(null);
  return <DialogPrimitive.Root>
    <div className="group/table relative my-4 min-w-0 overflow-hidden rounded-panel border border-border-subtle bg-surface-subtle" data-streamdown="table-wrapper">
      <TableActions table={inline} disabled={isAnimating} floating>
        <WithTooltip label="View fullscreen">
          <DialogPrimitive.Trigger asChild>
            <Button variant="ghost" size="icon-xs" disabled={isAnimating} aria-label="View fullscreen"><ArrowsExpand /></Button>
          </DialogPrimitive.Trigger>
        </WithTooltip>
      </TableActions>
      <div className="overflow-auto scrollbar-thin" data-chat-table-scroll>
        <table
          {...props}
          ref={inline}
          data-streamdown="table"
          className={cn(
            "my-0! [&_td:first-child]:border-l-0 [&_td:last-child]:border-r-0 [&_th:first-child]:border-l-0 [&_th:last-child]:border-r-0 [&_thead_tr:first-child_th]:border-t-0 [&_tbody_tr:last-child_td]:border-b-0",
            className,
          )}
        >
          {children}
        </table>
      </div>
    </div>
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-(--z-dialog-overlay) bg-background" />
      <DialogPrimitive.Content aria-describedby={undefined} className="prose-chat fixed inset-0 z-(--z-dialog) flex min-h-0 min-w-0 flex-col gap-2 bg-background p-4 outline-none" data-streamdown="table-fullscreen">
        <DialogPrimitive.Title className="sr-only">Table fullscreen</DialogPrimitive.Title>
        <TableActions table={expanded} disabled={isAnimating}>
          <WithTooltip label="Exit fullscreen">
            <DialogPrimitive.Close asChild>
              <Button variant="ghost" size="icon-sm" aria-label="Exit fullscreen"><X /></Button>
            </DialogPrimitive.Close>
          </WithTooltip>
        </TableActions>
        <div className="min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain" tabIndex={0} role="region" aria-label="Table content" data-chat-table-scroll>
          <table {...props} ref={expanded} className={className} data-streamdown="table">{children}</table>
        </div>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  </DialogPrimitive.Root>;
}
