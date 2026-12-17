import { useEffect, useMemo } from "react";
import { ArrowRight, ChevronDown, X } from "@/icons";
import { AgentMark, agentName } from "@/components/AgentMark";
import { Markdown } from "@/components/chat/Markdown";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import { cn } from "@/lib/cn";
import type { ChatLinkContext } from "@/lib/chatLinks";
import { useTabLogEvents } from "@/lib/agentEvents";
import { buildTranscript } from "@/lib/transcript";
import { modelLabel } from "@/lib/models";
import type { TabEntry } from "@/types/session";

/** Order a session's tabs chronologically by creation time (preserving array order on ties). */
export function orderedSessionTabs(tabs: readonly TabEntry[]): TabEntry[] {
  return [...tabs].sort((a, b) => {
    const ta = Date.parse(a.created ?? "") || 0;
    const tb = Date.parse(b.created ?? "") || 0;
    return ta - tb;
  });
}

/**
 * Partition 4+ session tabs so the breadcrumb bar stays on one clean line:
 * - Always keeps the first tab (where the chat started) and the latest tab visible.
 * - Always keeps the active tab visible outside the overflow menu even if it's in the middle.
 * - Moves remaining middle tabs into `hidden` for the `+N more` dropdown.
 */
export function partitionProviderTabs(
  ordered: readonly TabEntry[],
  activeTabId: string,
): { leading: TabEntry[]; hidden: TabEntry[]; trailing: TabEntry[] } {
  if (ordered.length <= 3) {
    return { leading: [...ordered], hidden: [], trailing: [] };
  }
  const first = ordered[0];
  const last = ordered[ordered.length - 1];
  const activeIdx = ordered.findIndex((t) => t.id === activeTabId);
  const keepTrailingIds = new Set<string>([last.id]);
  if (activeIdx > 0 && activeIdx < ordered.length - 1) {
    keepTrailingIds.add(ordered[activeIdx].id);
  } else {
    keepTrailingIds.add(ordered[ordered.length - 2].id);
  }
  const hidden: TabEntry[] = [];
  const trailing: TabEntry[] = [];
  for (let i = 1; i < ordered.length; i++) {
    const entry = ordered[i];
    if (keepTrailingIds.has(entry.id)) trailing.push(entry);
    else hidden.push(entry);
  }
  return { leading: [first], hidden, trailing };
}

function ProviderPill({
  entry,
  active,
  showIcons = true,
  onSelectTab,
  onCloseTab,
}: {
  entry: TabEntry;
  active: boolean;
  showIcons?: boolean;
  onSelectTab: (tabId: string) => void;
  onCloseTab?: (tabId: string) => void;
}) {
  const provider = entry.harness;
  const label = agentName(provider);
  const closeName = entry.title?.trim() || label;
  const model = entry.model ? modelLabel(provider, entry.model) : null;
  return (
    <span
      className={cn(
        "group/pill inline-flex shrink-0 items-center rounded-full transition-colors",
        active
          ? "bg-selected font-medium text-foreground ring-1 ring-inset ring-hairline-strong"
          : "bg-veil-raised/70 text-muted-foreground hover:bg-surface-hover hover:text-foreground",
      )}
    >
      <button
        type="button"
        role="tab"
        aria-selected={active}
        data-testid="session-provider-pill"
        data-provider={provider}
        data-tab-id={entry.id}
        title={model ? `${label} · ${model}` : label}
        onClick={() => {
          if (!active) onSelectTab(entry.id);
        }}
        className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      >
        {showIcons && <AgentMark id={provider} className="size-3 shrink-0" decorative brand />}
        <span>{entry.title?.trim() || label}</span>
        {model && <span className="hidden max-w-28 truncate text-2xs text-faint sm:inline">· {model}</span>}
      </button>
      {onCloseTab && (
        <button
          type="button"
          aria-label={`Close ${closeName}`}
          title={`Close ${closeName}`}
          onClick={() => onCloseTab(entry.id)}
          className="-ml-1 mr-1 inline-flex size-4 items-center justify-center rounded-full text-faint opacity-0 transition-opacity hover:bg-veil-strong hover:text-foreground group-hover/pill:opacity-100 focus-visible:opacity-100"
        >
          <X className="size-2.5" aria-hidden />
        </button>
      )}
    </span>
  );
}

/**
 * Compact horizontal provider breadcrumb bar rendered inside the chat pane
 * whenever a session spans multiple providers/tabs. Replaces vertical nested
 * rows in the Left Sidebar and smartly collapses 4+ switches into a `+N more`
 * dropdown while keeping the start, active, and latest providers visible.
 */
export function SessionProviderBar({
  tabs,
  activeTabId,
  showIcons = true,
  onSelectTab,
  onCloseTab,
}: {
  tabs: readonly TabEntry[];
  activeTabId: string;
  showIcons?: boolean;
  onSelectTab: (tabId: string) => void;
  onCloseTab?: (tabId: string) => void;
}) {
  const ordered = useMemo(() => orderedSessionTabs(tabs), [tabs]);
  const { leading, hidden, trailing } = useMemo(
    () => partitionProviderTabs(ordered, activeTabId),
    [ordered, activeTabId],
  );
  if (ordered.length < 2) return null;

  return (
    <div
      data-testid="session-provider-bar"
      className="flex shrink-0 items-center gap-1.5 overflow-x-auto border-b border-hairline bg-chrome/60 px-4 py-1.5 text-xs scrollbar-none"
      role="tablist"
      aria-label="Providers used in this session"
    >
      <span className="shrink-0 text-2xs font-medium text-faint">Providers</span>
      {leading.map((entry, idx) => (
        <span key={entry.id} className="inline-flex shrink-0 items-center gap-1.5">
          {idx > 0 && <ArrowRight className="size-3 shrink-0 text-faint" aria-hidden />}
          <ProviderPill entry={entry} active={entry.id === activeTabId} showIcons={showIcons} onSelectTab={onSelectTab} onCloseTab={onCloseTab} />
        </span>
      ))}
      {hidden.length > 0 && (
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <ArrowRight className="size-3 shrink-0 text-faint" aria-hidden />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                data-testid="session-provider-overflow"
                aria-label={`Show ${hidden.length} more provider switches`}
                title={`${ordered.length} total switches in this session`}
                className="inline-flex items-center gap-1 rounded-full bg-veil-raised px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <span>+{hidden.length} more</span>
                <ChevronDown className="size-3 shrink-0 text-faint" aria-hidden />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-64 rounded-xl p-1.5" data-testid="session-provider-overflow-menu">
              <DropdownMenuLabel className="text-2xs text-faint">
                Earlier switches ({hidden.length})
              </DropdownMenuLabel>
              {hidden.map((entry) => {
                const label = agentName(entry.harness);
                const display = entry.title?.trim() || label;
                const model = entry.model ? modelLabel(entry.harness, entry.model) : null;
                return (
                  <DropdownMenuItem
                    key={entry.id}
                    data-testid="session-provider-overflow-item"
                    data-tab-id={entry.id}
                    className="gap-2 text-xs"
                    onSelect={() => {
                      if (entry.id !== activeTabId) onSelectTab(entry.id);
                    }}
                  >
                    {showIcons && <AgentMark id={entry.harness} className="size-3.5 shrink-0" decorative brand />}
                    <span className="min-w-0 flex-1 truncate">{display}</span>
                    {model && <span className="max-w-24 shrink-0 truncate font-mono text-2xs text-faint">{model}</span>}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
      )}
      {trailing.map((entry) => (
        <span key={entry.id} className="inline-flex shrink-0 items-center gap-1.5">
          <ArrowRight className="size-3 shrink-0 text-faint" aria-hidden />
          <ProviderPill entry={entry} active={entry.id === activeTabId} showIcons={showIcons} onSelectTab={onSelectTab} onCloseTab={onCloseTab} />
        </span>
      ))}
    </div>
  );
}

/**
 * Inline divider drawn inside the chat scroll stream between an earlier
 * provider's turns and the provider that took over.
 */
export function ProviderHandoffDivider({
  fromTab,
  toTab,
  showIcons = true,
  onSwitchToSource,
}: {
  fromTab: TabEntry;
  toTab: TabEntry;
  showIcons?: boolean;
  onSwitchToSource?: () => void;
}) {
  const fromLabel = agentName(fromTab.harness);
  const toLabel = agentName(toTab.harness);
  const toModel = toTab.model ? modelLabel(toTab.harness, toTab.model) : null;

  return (
    <div
      data-testid="provider-handoff-divider"
      data-from-provider={fromTab.harness}
      data-to-provider={toTab.harness}
      className="my-5 flex items-center gap-3 text-xs text-muted-foreground"
    >
      <div className="h-px flex-1 bg-hairline-strong" aria-hidden />
      <div className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-hairline-strong bg-card px-3 py-1">
        {showIcons && <AgentMark id={fromTab.harness} className="size-3 shrink-0" decorative brand />}
        <span className="shrink-0">{fromLabel}</span>
        <ArrowRight className="size-3 shrink-0 text-faint" aria-hidden />
        {showIcons && <AgentMark id={toTab.harness} className="size-3 shrink-0" decorative brand />}
        <span className="truncate font-medium text-foreground">
          Switched to {toLabel}
          {toModel ? ` · ${toModel}` : ""}
        </span>
        {onSwitchToSource && (
          <button
            type="button"
            onClick={onSwitchToSource}
            className="ml-1 shrink-0 rounded-sm text-2xs text-faint underline-offset-2 hover:text-foreground hover:underline"
          >
            Open {fromLabel}
          </button>
        )}
      </div>
      <div className="h-px flex-1 bg-hairline-strong" aria-hidden />
    </div>
  );
}

function PriorTabSegment({
  logSessionId,
  sourceTab,
  nextTab,
  showIcons = true,
  linkContext,
  webLinksOnly = false,
  onLoadTab,
  onOpenTab,
}: {
  logSessionId: string;
  sourceTab: TabEntry;
  nextTab: TabEntry;
  showIcons?: boolean;
  linkContext?: ChatLinkContext;
  webLinksOnly?: boolean;
  onLoadTab?: (tabId: string) => void;
  onOpenTab: (tabId: string) => void;
}) {
  const log = useTabLogEvents(logSessionId, sourceTab.id);
  useEffect(() => {
    if (log.events.length === 0 && onLoadTab) {
      onLoadTab(sourceTab.id);
    }
  }, [log.events.length, onLoadTab, sourceTab.id]);
  const transcript = useMemo(() => buildTranscript(log.events, false), [log.events]);
  const providerLabel = agentName(sourceTab.harness);
  const model = sourceTab.model ? modelLabel(sourceTab.harness, sourceTab.model) : null;

  return (
    <section
      data-testid="prior-provider-segment"
      data-provider-segment={sourceTab.id}
      data-provider={sourceTab.harness}
      aria-label={`Earlier turns with ${providerLabel}`}
      className="mb-2"
    >
      {transcript.turns.length > 0 && (
        <div className="flex flex-col gap-4 opacity-90">
          {transcript.turns.map((turn) => {
            const answer = turn.work
              .filter((w): w is Extract<typeof w, { kind: "text" }> => w.kind === "text" && !!w.text.trim())
              .map((w) => w.text)
              .join("\n\n") || turn.finalText || "";
            const turnProvider = turn.agent || sourceTab.harness;
            const turnModel = turn.model ? modelLabel(turnProvider, turn.model) : model;
            return (
              <div key={turn.key} className="flex flex-col gap-2.5">
                {turn.prompt?.text && (
                  <div className="ml-auto max-w-[82%] rounded-2xl rounded-br-sm border border-hairline bg-veil-raised px-3.5 py-2 text-sm text-foreground">
                    <p className="whitespace-pre-wrap break-words">{turn.prompt.text}</p>
                  </div>
                )}
                {answer && (
                  <div className="flex flex-col gap-1.5">
                    {showIcons && (
                      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <AgentMark id={turnProvider} className="size-3.5 shrink-0" decorative brand />
                        <span className="font-medium text-foreground">{agentName(turnProvider)}</span>
                        {turnModel && (
                          <span className="rounded-sm border border-hairline bg-card px-1.5 py-0.5 font-mono text-2xs text-faint">
                            {turnModel}
                          </span>
                        )}
                      </div>
                    )}
                    <div className="text-sm leading-relaxed text-foreground/90">
                      <Markdown
                        text={answer}
                        linkContext={linkContext}
                        webLinksOnly={webLinksOnly}
                      />
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      <ProviderHandoffDivider
        fromTab={sourceTab}
        toTab={nextTab}
        showIcons={showIcons}
        onSwitchToSource={() => onOpenTab(sourceTab.id)}
      />
    </section>
  );
}

/**
 * Renders earlier sibling tabs' turns above the active tab's turns inside the
 * chat scroll container, separated by inline ProviderHandoffDividers so the
 * conversation reads as one unified timeline across provider switches.
 */
export function PriorProviderTimeline({
  logSessionId,
  tabs,
  activeTab,
  showIcons = true,
  linkContext,
  webLinksOnly = false,
  onLoadTab,
  onOpenTab,
}: {
  logSessionId: string;
  tabs: readonly TabEntry[];
  activeTab: TabEntry;
  showIcons?: boolean;
  linkContext?: ChatLinkContext;
  webLinksOnly?: boolean;
  onLoadTab?: (tabId: string) => void;
  onOpenTab: (tabId: string) => void;
}) {
  const ordered = useMemo(() => orderedSessionTabs(tabs), [tabs]);
  const activeIdx = ordered.findIndex((t) => t.id === activeTab.id);
  if (ordered.length < 2 || activeIdx <= 0) return null;

  const priorTabs = ordered.slice(0, activeIdx);
  return (
    <div data-testid="prior-provider-timeline">
      {priorTabs.map((sourceTab, idx) => (
        <PriorTabSegment
          key={sourceTab.id}
          logSessionId={logSessionId}
          sourceTab={sourceTab}
          nextTab={priorTabs[idx + 1] ?? activeTab}
          showIcons={showIcons}
          linkContext={linkContext}
          webLinksOnly={webLinksOnly}
          onLoadTab={onLoadTab}
          onOpenTab={onOpenTab}
        />
      ))}
    </div>
  );
}
