import { createTerminal, TerminalView } from "./TerminalView";

/** A lifecycle terminal has no session: its log survives a failed removal. */
export function ArchiveTerminal({ pane, output }: { pane: string; output?: string | null }) {
  return <section aria-label="Archive script terminal" className="mt-3 overflow-hidden rounded-xl border border-hairline">
    <h3 className="border-b border-hairline px-3 py-1.5 text-xs font-medium text-muted-foreground">Archive script</h3>
    <div className="h-48"><TerminalView id={output == null ? pane : `log:${pane}`} visible redraw={false} create={output == null ? undefined : (mode) => {
      const instance = createTerminal(mode);
      instance.term.options.disableStdin = true;
      instance.term.write(output);
      return instance;
    }} /></div>
  </section>;
}
