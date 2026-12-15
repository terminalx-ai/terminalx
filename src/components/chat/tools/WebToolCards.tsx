import { useMemo } from "react";
import { StatusPinwheel } from "@/components/ui/StatusPinwheel";
import { ChevronRight, CircleAlert, ExternalLink, Globe, Search } from "@/icons";
import { cn } from "@/lib/cn";
import { useDisclosure } from "../disclosures";
import { ChatLink } from "../ChatLink";
import { LinkedText } from "../LinkedText";
import type { ToolCardProps } from "./types";

interface SearchHit {
  title: string;
  url: string;
}

function extractSearchHits(text?: string): SearchHit[] {
  if (!text) return [];
  const hits: SearchHit[] = [];
  const seen = new Set<string>();
  // Match markdown links [title](https://...)
  for (const match of text.matchAll(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g)) {
    const url = match[2];
    if (!seen.has(url)) {
      seen.add(url);
      hits.push({ title: match[1].trim() || url, url });
    }
  }
  // Fallback bare URLs if no markdown links were found
  if (!hits.length) {
    for (const match of text.matchAll(/https?:\/\/[^\s"'<>)\]]+/g)) {
      const url = match[0].replace(/[.,;]+$/, "");
      if (!seen.has(url)) {
        seen.add(url);
        hits.push({ title: hostOf(url) || url, url });
      }
    }
  }
  return hits;
}

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, "");
  } catch {
    return rawUrl;
  }
}

/** Specialized card for `WebSearch` / `web_search` tool calls (03.11, PRO-227). */
export function WebSearchCard({ call, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`websearch:${call.callId}`, defaultOpen ?? false);
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const query = typeof input.query === "string" ? input.query.trim() : typeof input.q === "string" ? input.q.trim() : "";
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;
  const hits = useMemo(() => extractSearchHits(call.result?.text), [call.result?.text]);
  const hasBody = !!call.result?.text?.trim() || hits.length > 0;

  return (
    <div className="my-1.5 overflow-hidden rounded-control border border-border-subtle bg-surface-subtle" data-testid="web-search-card">
      <div
        onClick={() => { if (hasBody) setOpen((o) => !o); }}
        className={cn("flex items-center gap-2 px-3 py-1.5 text-xs transition-colors", hasBody && "cursor-pointer hover:bg-surface-hover")}
      >
        <button
          type="button"
          disabled={!hasBody}
          aria-expanded={hasBody ? open : undefined}
          aria-label={`${open ? "Collapse" : "Expand"} ${done ? "Searched" : "Searching"} ${query}`}
          onClick={(e) => { e.stopPropagation(); if (hasBody) setOpen((o) => !o); }}
          className="flex shrink-0 items-center gap-2 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {!done ? (
            <StatusPinwheel state="working" decorative />
          ) : failed ? (
            <CircleAlert className="size-3.5 shrink-0 text-destructive" />
          ) : (
            <Search className="size-3.5 shrink-0 text-merged" />
          )}
          <span className="shrink-0 font-medium text-foreground">{done ? "Searched web" : "Searching web"}</span>
        </button>
        {query && (
          <span className="min-w-0 truncate rounded bg-well px-1.5 py-0.5 font-mono text-2xs text-foreground/90" title={query}>
            {query}
          </span>
        )}
        {done && !failed && hits.length > 0 && (
          <span className="ml-auto shrink-0 text-2xs tabular-nums text-faint" data-testid="web-search-count">
            {hits.length} {hits.length === 1 ? "result" : "results"}
          </span>
        )}
        {hasBody && <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform", hits.length === 0 && "ml-auto", open && "rotate-90")} />}
      </div>
      {open && hasBody && (
        <div className="border-t border-hairline px-3 py-2 text-xs">
          {hits.length > 0 ? (
            <ul className="space-y-1">
              {hits.slice(0, 8).map((hit) => (
                <li key={hit.url} className="flex items-center gap-1.5 min-w-0">
                  <ExternalLink className="size-3 shrink-0 text-faint" aria-hidden />
                  <ChatLink href={hit.url} context={linkContext} className="min-w-0 truncate text-foreground hover:underline">
                    {hit.title}
                  </ChatLink>
                  <span className="shrink-0 text-2xs text-faint">{hostOf(hit.url)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <pre className={cn("max-h-60 overflow-auto scrollbar-thin rounded-md bg-well px-2.5 py-2 font-mono text-2xs whitespace-pre-wrap select-text", failed ? "text-destructive" : "text-muted-foreground")}>
              <LinkedText text={call.result!.text.slice(0, 8000)} context={linkContext} />
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/** Specialized card for `WebFetch` tool calls (03.11, PRO-227). */
export function WebFetchCard({ call, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`webfetch:${call.callId}`, defaultOpen ?? false);
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const url = typeof input.url === "string" ? input.url.trim() : "";
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  const done = !!call.result || !!call.abandoned;
  const failed = !!call.result?.isError;
  const hasBody = !!call.result?.text?.trim() || !!prompt;

  return (
    <div className="my-1.5 overflow-hidden rounded-control border border-border-subtle bg-surface-subtle" data-testid="web-fetch-card">
      <div
        onClick={() => { if (hasBody) setOpen((o) => !o); }}
        className={cn("flex items-center gap-2 px-3 py-1.5 text-xs transition-colors", hasBody && "cursor-pointer hover:bg-surface-hover")}
      >
        <button
          type="button"
          disabled={!hasBody}
          aria-expanded={hasBody ? open : undefined}
          aria-label={`${open ? "Collapse" : "Expand"} ${done ? "Fetched" : "Fetching"} ${url}`}
          onClick={(e) => { e.stopPropagation(); if (hasBody) setOpen((o) => !o); }}
          className="flex shrink-0 items-center gap-2 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring/40"
        >
          {!done ? (
            <StatusPinwheel state="working" decorative />
          ) : failed ? (
            <CircleAlert className="size-3.5 shrink-0 text-destructive" />
          ) : (
            <Globe className="size-3.5 shrink-0 text-merged" />
          )}
          <span className="shrink-0 font-medium text-foreground">{done ? "Fetched page" : "Fetching page"}</span>
        </button>
        {url && (
          <span className="min-w-0 flex-1 truncate font-mono text-2xs text-muted-foreground" onClick={(e) => e.stopPropagation()}>
            <ChatLink href={url} context={linkContext} className="hover:underline">
              {url}
            </ChatLink>
          </span>
        )}
        {hasBody && <ChevronRight aria-hidden className={cn("size-3.5 shrink-0 text-faint transition-transform", !url && "ml-auto", open && "rotate-90")} />}
      </div>
      {open && hasBody && (
        <div className="space-y-2 border-t border-hairline px-3 py-2 text-xs">
          {prompt && <p className="text-muted-foreground">{prompt}</p>}
          {call.result?.text?.trim() && (
            <pre className={cn("max-h-60 overflow-auto scrollbar-thin rounded-md bg-well px-2.5 py-2 font-mono text-2xs whitespace-pre-wrap select-text", failed ? "text-destructive" : "text-muted-foreground")}>
              <LinkedText text={call.result.text.slice(0, 8000)} context={linkContext} />
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
