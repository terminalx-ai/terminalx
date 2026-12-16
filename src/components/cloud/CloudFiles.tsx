import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CaseSensitive, FileText, Regex, Search, WholeWord } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import type { WorkspaceConnectionState, WorkspaceRpcClient } from "@terminalx/portable/workspace";
import { Button } from "@/components/ui/button";
import { EditorSplit } from "@/components/editor/EditorSplit";
import { SearchToggle } from "@/components/editor/SearchControls";
import { FileTreeView } from "@/components/files/FileTreeView";
import { effectiveYou, useCollab } from "@/lib/cloudCollab";
import { isPanelEditor, openSplitFile, useEditors } from "@/lib/editors";
import type { TextHit, TextSearch } from "@/lib/api";
import { cn } from "@/lib/cn";
import { cloudFileSource, fileErrorText, registerFileSource, StaleRequestError, type FileSource } from "@/lib/workspaceFiles";
import {
  adaptUnifiedClientForLegacyConsumers,
  type WorkspaceRpcClient as UnifiedWorkspaceRpcClient,
} from "@/lib/unifiedWorkspace";
import { useMachinePlace } from "./workspacePlace";

/** The display root of a cloud workspace's files; never a path on this computer. */
export function cloudRoot(workspaceKey: string): string {
  return `cloud://${workspaceKey}`;
}

/**
 * A cloud workspace's files (PRO-24): the same tree and editor as a local
 * checkout, reading and writing through the runtime's `fs/1`. Editors stay
 * open (and unsaved text is kept) across reconnects and while the page is
 * closed; requests still on their way when the workspace closes are
 * cancelled or dropped.
 */
export function CloudFilesView({
  workspaceKey,
  name,
  client,
  unifiedClient = null,
  state,
  active,
}: {
  workspaceKey: string;
  name: string;
  client: WorkspaceRpcClient;
  /** Unified `WorkspaceRpcClient` bridged via `createCloudViewBridge` (PRO-614). */
  unifiedClient?: UnifiedWorkspaceRpcClient | null;
  state: WorkspaceConnectionState;
  active: boolean;
}) {
  const connected = state.state === "connected";
  const machine = useMachinePlace();
  const isMachine = !!machine;
  const collab = useCollab(workspaceKey);
  const you = effectiveYou(state, collab);
  // Read-only unless connected with manage authority (and manager role when shared).
  const readOnly = !(connected && state.authority === "manage" && (!you || you.role === "manager"));
  const generation = connected ? `${state.runtimeGeneration}:${state.runtimeEpoch ?? ""}:${state.link ?? ""}` : null;
  const rpcClient = useMemo(
    () => adaptUnifiedClientForLegacyConsumers(unifiedClient, client),
    [unifiedClient, client],
  );
  const source = useMemo(
    () => cloudFileSource(workspaceKey, rpcClient, readOnly, "", undefined, isMachine),
    [workspaceKey, rpcClient, readOnly, isMachine],
  );
  useLayoutEffect(() => {
    const unregister = registerFileSource(source);
    return () => {
      unregister();
      source.dispose();
    };
  }, [source]);
  const [refreshTick, setRefreshTick] = useState(0);
  const lastGeneration = useRef<string | null>(generation);
  useEffect(() => {
    if (generation && lastGeneration.current && generation !== lastGeneration.current) {
      setRefreshTick((tick) => tick + 1);
    }
    if (generation) lastGeneration.current = generation;
  }, [generation]);
  const [panel, setPanel] = useState<"files" | "search">("files");
  const root = cloudRoot(workspaceKey);
  const editors = useEditors();
  const open = editors.editors.some((entry) => entry.sessionId === workspaceKey && !isPanelEditor(entry));

  return (
    <div className="flex min-h-0 flex-1" data-testid="cloud-files" data-unified-bridge={unifiedClient ? "active" : undefined}>
      <aside className="flex w-64 shrink-0 flex-col border-r border-hairline bg-raised/35">
        <div className="flex shrink-0 items-center gap-1 border-b border-hairline bg-raised/60 px-2 py-1" role="tablist" aria-label="Files panel">
          <Button size="xs" role="tab" aria-selected={panel === "files"} variant={panel === "files" ? "secondary" : "ghost"} onClick={() => setPanel("files")}>
            <FileText className="size-3.5" /> Files
          </Button>
          <Button size="xs" role="tab" aria-selected={panel === "search"} variant={panel === "search" ? "secondary" : "ghost"} onClick={() => setPanel("search")}>
            <Search className="size-3.5" /> Search
          </Button>
          {readOnly && connected && <span className="ml-auto rounded-full border border-hairline bg-well px-1.5 py-0.5 text-3xs text-muted-foreground">read-only</span>}
        </div>
        <div className={cn("min-h-0 flex-1", panel !== "files" && "hidden")}>
          <FileTreeView
            sessionId={workspaceKey}
            root={root}
            rootName={name}
            active={active && panel === "files" && connected}
            refreshTick={refreshTick}
            source={source}
            onOpenFile={(rel, line) => openSplitFile(workspaceKey, root, rel, line ? { line } : undefined, root, source.key)}
          />
        </div>
        <div className={cn("flex min-h-0 flex-1 flex-col", panel !== "search" && "hidden")}>
          <CloudSearch source={source} sessionId={workspaceKey} root={root} active={active && panel === "search" && connected} />
        </div>
      </aside>
      <div className="@container/editor-host relative flex min-h-0 min-w-0 flex-1">
        {!open && (
          <div className="flex flex-1 items-center justify-center text-xs text-muted-foreground">
            {connected ? "Open a file from the tree." : machine ? `Files appear once ${machine.name} is connected.` : "Files appear once the workspace is connected."}
          </div>
        )}
        <EditorSplit sessionId={workspaceKey} active={active} fill />
      </div>
    </div>
  );
}

/** A hit's line with each match highlighted. */
function HitLine({ hit }: { hit: TextHit }) {
  if (!hit.matches?.length) return <>{hit.text}</>;
  const parts: ReactNode[] = [];
  let last = 0;
  hit.matches.forEach(([start, end], i) => {
    if (start > hit.text.length || start < last) return;
    if (start > last) parts.push(hit.text.slice(last, start));
    parts.push(
      <mark key={`m${i}`} className="rounded-sm bg-warning/30 text-foreground">
        {hit.text.slice(start, end)}
      </mark>,
    );
    last = Math.min(end, hit.text.length);
  });
  if (last < hit.text.length) parts.push(hit.text.slice(last));
  return <>{parts}</>;
}

/**
 * Search a cloud workspace's files. A new query cancels the one before it on
 * the runtime, and only the latest query's answer is ever shown. Results
 * persist across Files/Search tab switches while the query stays unchanged.
 */
export function CloudSearch({ source, sessionId, root, active }: { source: FileSource; sessionId: string; root: string; active: boolean }) {
  const machine = useMachinePlace();
  const [query, setQuery] = useState("");
  const [regex, setRegex] = useState(false);
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [result, setResult] = useState<TextSearch | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const lastCompleted = useRef<{ source: FileSource; query: string; regex: boolean; caseSensitive: boolean; wholeWord: boolean } | null>(null);

  useEffect(() => {
    if (!query.trim() || !source.search) {
      lastCompleted.current = null;
      setResult(null);
      setError(null);
      setBusy(false);
      return;
    }
    if (!active) {
      setBusy(false);
      return;
    }
    const prev = lastCompleted.current;
    if (prev && prev.source === source && prev.query === query && prev.regex === regex && prev.caseSensitive === caseSensitive && prev.wholeWord === wholeWord) {
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setBusy(true);
      source
        .search!({ query, regex, caseSensitive, wholeWord }, controller.signal)
        .then((found) => {
          if (controller.signal.aborted) return;
          lastCompleted.current = { source, query, regex, caseSensitive, wholeWord };
          setResult(found);
          setError(null);
        })
        .catch((e: unknown) => {
          if (controller.signal.aborted || e instanceof StaleRequestError || (e instanceof Error && e.name === "AbortError")) return;
          setError(fileErrorText(e));
        })
        .finally(() => {
          if (!controller.signal.aborted) setBusy(false);
        });
    }, 200);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, query, regex, caseSensitive, wholeWord, source]);

  const groups = useMemo(() => {
    const byFile = new Map<string, TextHit[]>();
    for (const hit of result?.hits ?? []) byFile.set(hit.path, [...(byFile.get(hit.path) ?? []), hit]);
    return [...byFile.entries()];
  }, [result]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="cloud-search">
      <div className="flex shrink-0 items-center gap-1 border-b border-hairline px-2 py-1">
        <input
          aria-label={machine ? `Search ${machine.name}` : "Search the workspace"}
          className="min-w-0 flex-1 rounded-md border border-hairline bg-well px-2 py-1 text-xs text-foreground placeholder:text-faint outline-none focus:border-ring focus:ring-2 focus:ring-ring/20"
          placeholder="Search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <SearchToggle label="Match case" pressed={caseSensitive} onClick={() => setCaseSensitive((on) => !on)}>
          <CaseSensitive />
        </SearchToggle>
        <SearchToggle label="Match whole word" pressed={wholeWord} onClick={() => setWholeWord((on) => !on)}>
          <WholeWord />
        </SearchToggle>
        <SearchToggle label="Regular expression" pressed={regex} onClick={() => setRegex((on) => !on)}>
          <Regex />
        </SearchToggle>
      </div>
      <div className="flex shrink-0 items-center gap-1 px-2 py-1 text-2xs text-faint" role="status">
        {busy && <ProcessingMark tone="current" decorative className="size-3" />}
        {error ? (
          <span className="text-destructive">{error}</span>
        ) : result ? (
          <span>
            {result.hits.length}
            {result.capped ? "+" : ""} results in {result.files} files{result.capped ? " (narrow the search to see all)" : ""}
          </span>
        ) : null}
      </div>
      <div className="min-h-0 flex-1 overflow-auto scrollbar-thin">
        {groups.map(([path, hits]) => (
          <div key={path} className="py-0.5">
            <div className="truncate px-2 text-xs font-medium text-foreground" title={path}>
              {path}
            </div>
            {hits.map((hit) => (
              <button
                key={`${hit.line}:${hit.col}`}
                type="button"
                className="flex w-full min-w-0 gap-2 px-3 py-0.5 text-left text-xs text-muted-foreground hover:bg-veil-raised hover:text-foreground"
                onClick={() => openSplitFile(sessionId, root, hit.path, { line: hit.line, col: hit.col }, root, source.key)}
              >
                <span className="shrink-0 tabular-nums text-faint">{hit.line}</span>
                <span className="truncate font-mono">
                  <HitLine hit={hit} />
                </span>
              </button>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
