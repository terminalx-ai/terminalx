import { useMemo, useState } from "react";
import { Globe, Search } from "@/icons";
import { useDisclosure } from "../disclosures";
import { ChatLink } from "../ChatLink";
import { LinkedText } from "../LinkedText";
import { firstLine, ShowMore, ToolOutput, ToolStep, toolStepState } from "./ToolStep";
import type { ToolCardProps } from "./types";

const HITS_SHOWN = 8;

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

/** A web search: the question, how many pages it found, and those pages as links. */
export function WebSearchCard({ call, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`websearch:${call.callId}`, defaultOpen ?? false);
  const [all, setAll] = useState(false);
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const query = typeof input.query === "string" ? input.query.trim() : typeof input.q === "string" ? input.q.trim() : "";
  const state = toolStepState(call);
  const failed = state === "failed";
  const hits = useMemo(() => (failed ? [] : extractSearchHits(call.result?.text)), [call.result?.text, failed]);
  const hasBody = !!call.result?.text?.trim();
  const shown = all ? hits : hits.slice(0, HITS_SHOWN);

  return (
    <ToolStep
      testId="web-search-card"
      state={state}
      icon={Search}
      tone="text-merged"
      verb={state === "running" ? "Searching the web" : failed ? "Couldn't search the web" : "Searched the web"}
      label={`web search for ${query}`}
      target={query && <>for {query}</>}
      targetTitle={query}
      fact={failed ? firstLine(call.result?.text) : hits.length > 0 && <span data-testid="web-search-count">{hits.length} {hits.length === 1 ? "result" : "results"}</span>}
      open={open}
      onToggle={hasBody ? () => setOpen((o) => !o) : undefined}
    >
      {!hasBody ? null : hits.length > 0 ? (
        <ul className="space-y-1 py-0.5">
          {shown.map((hit) => (
            <li key={hit.url} className="flex min-w-0 items-baseline gap-2">
              <ChatLink href={hit.url} context={linkContext} className="min-w-0 truncate text-foreground">{hit.title}</ChatLink>
              <span className="shrink-0 text-faint">{hostOf(hit.url)}</span>
            </li>
          ))}
          {shown.length < hits.length && <li><ShowMore onClick={() => setAll(true)}>Show {hits.length - shown.length} more</ShowMore></li>}
        </ul>
      ) : (
        <ToolOutput failed={failed}><LinkedText text={call.result!.text.slice(0, 8000)} context={linkContext} /></ToolOutput>
      )}
    </ToolStep>
  );
}

/** A page the agent read: its address, what it was looking for there, and what it got. */
export function WebFetchCard({ call, defaultOpen, linkContext }: ToolCardProps) {
  const [open, setOpen] = useDisclosure(`webfetch:${call.callId}`, defaultOpen ?? false);
  const input = (call.input && typeof call.input === "object" ? call.input : {}) as Record<string, unknown>;
  const url = typeof input.url === "string" ? input.url.trim() : "";
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  const state = toolStepState(call);
  const failed = state === "failed";
  const hasBody = !!call.result?.text?.trim() || !!prompt;

  return (
    <ToolStep
      testId="web-fetch-card"
      state={state}
      icon={Globe}
      tone="text-merged"
      verb={state === "running" ? "Reading page" : failed ? "Couldn't read page" : "Read page"}
      label={`page ${url}`}
      target={url && <span onClick={(event) => event.stopPropagation()}><ChatLink href={url} context={linkContext} className="hover:underline">{url}</ChatLink></span>}
      targetTitle={url}
      fact={failed ? firstLine(call.result?.text) : null}
      open={open}
      onToggle={hasBody ? () => setOpen((o) => !o) : undefined}
    >
      {hasBody ? (
        <div className="space-y-2">
          {prompt && <p className="max-w-[70ch] text-muted-foreground select-text">{prompt}</p>}
          {call.result?.text?.trim() && <ToolOutput failed={failed}><LinkedText text={call.result.text.slice(0, 8000)} context={linkContext} /></ToolOutput>}
        </div>
      ) : null}
    </ToolStep>
  );
}
