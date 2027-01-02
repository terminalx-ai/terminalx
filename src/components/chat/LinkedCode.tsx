import { createContext, memo, useContext, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { CodeBlockContainer, CodeBlockCopyButton, CodeBlockHeader } from "streamdown";
import type { CodeHighlighterPlugin, HighlightResult } from "@streamdown/code";
import { textLinks } from "@terminalx/portable/textLinks";
import type { ChatLinkContext } from "@/lib/chatLinks";
import { coloured, linesOf } from "@/lib/codeHighlight";
import { ChatLink } from "./ChatLink";

type Tokens = HighlightResult["tokens"][number];
/** Whether the text around a block is still being written. */
export const BeingWritten = createContext(false);
/** From here on a block scrolls by itself. */
export const BLOCK_HEIGHT = "24rem";
/** Lines drawn together. */
const PART_LINES = 50;

/** One line inside a coloured or linked part. Memoised so appending to the active 50-line part skips unchanged lines and their links. */
const CodeLine = memo(function CodeLine({
  line,
  tokens,
  mode,
  context,
  links,
  newline,
}: {
  line: string;
  tokens: Tokens | undefined;
  mode: string;
  context?: ChatLinkContext;
  links: boolean;
  newline: boolean;
}) {
  const parts = useMemo(() => (links ? textLinks(line) : [{ text: line }]), [line, links]);
  let offset = 0;
  const spans = (tokens ?? [{ content: line, color: "inherit" } as Tokens[number]]).map((token) => {
    const start = offset;
    offset += token.content.length;
    const font = token.fontStyle ?? 0;
    const style: CSSProperties = { color: token.htmlStyle?.[mode === "dark" ? "--shiki-dark" : "color"] ?? token.color, fontStyle: font & 1 ? "italic" : undefined, fontWeight: font & 2 ? "bold" : undefined };
    return { token, start, end: offset, style };
  });
  let from = 0;
  return <span>{parts.map((part, partIndex) => {
    const start = from;
    from += part.text.length;
    const content = spans.filter((span) => span.end > start && span.start < from).map((span, index) => <span key={index} style={span.style}>{span.token.content.slice(Math.max(0, start - span.start), Math.min(span.token.content.length, from - span.start))}</span>);
    return "href" in part && part.href ? <ChatLink key={partIndex} href={part.href} context={context}>{content}</ChatLink> : <span key={partIndex}>{content}</span>;
  })}{newline ? "\n" : null}</span>;
});

/** Some lines of a block. They are drawn anew only for other words or colours of their own, so a long block grows and gets its colours at little cost. */
const Part = memo(function Part({ text, tokens, mode, context, links }: { text: string; tokens: Tokens[] | null; mode: string; context?: ChatLinkContext; links: boolean }) {
  const lines = useMemo(() => (!tokens && !links ? null : text.split("\n")), [text, tokens, links]);
  // Nothing to tell apart in it: a single text.
  if (!lines) return text;
  const last = lines.length - 1;
  return lines.map((line, lineIndex) => (
    <CodeLine key={lineIndex} line={line} tokens={tokens?.[lineIndex]} mode={mode} context={context} links={links} newline={lineIndex < last} />
  ));
}, (one, other) => one.text === other.text && one.mode === other.mode && one.context === other.context && one.links === other.links
  && (one.tokens === other.tokens || (!!one.tokens && !!other.tokens && one.tokens.every((line, i) => line === other.tokens![i]))));

/** Count lines carrying at least one non-plain syntax token, to avoid redundant synchronous re-renders while streaming. */
function colouredLineCount(tokens: HighlightResult["tokens"]): number {
  let count = 0;
  for (let i = 0; i < tokens.length; i++) {
    const line = tokens[i];
    if (line.some((token) => token.color !== "inherit")) count++;
  }
  return count;
}

/** Keep syntax colours while making URLs clickable even when the highlighter
 * splits a URL across several tokens. Copy still uses the raw code. Without
 * `links` it is a block of many lines, in the frame of Streamdown's own. */
export const LinkedCode = memo(function LinkedCode({ code, language, mode, plugin, context, inline = false, links = true }: { inline?: boolean; links?: boolean; code: string; language: string; mode: string; plugin: CodeHighlighterPlugin; context?: ChatLinkContext }) {
  const [highlight, setHighlight] = useState<{ code: string; language: string; result: HighlightResult; colouredLines: number } | null>(null);
  const trimmedCode = useMemo(() => code.replace(/\n+$/, ""), [code]);
  // Before it is painted, so that a block being written keeps its colours from one state to the next.
  useLayoutEffect(() => {
    let active = true;
    const lang = language as Parameters<CodeHighlighterPlugin["supportsLanguage"]>[0];
    if (plugin.supportsLanguage(lang)) {
      const accept = (result: HighlightResult, sync: boolean) => {
        if (!active) return;
        const colouredLines = colouredLineCount(result.tokens);
        setHighlight((prev) => {
          // While streaming, `withOwnStore` returns the existing prefix colours synchronously
          // with plain tail lines; `coloured(prev, trimmedCode)` already derives that exact view.
          if (sync && prev && prev.language === language && trimmedCode.startsWith(prev.code) && colouredLines <= prev.colouredLines) {
            return prev;
          }
          return { code: trimmedCode, language, result, colouredLines };
        });
      };
      const result = plugin.highlight({ code: trimmedCode, language: lang, themes: plugin.getThemes() }, (asyncResult) => accept(asyncResult, false));
      if (result) accept(result, true);
    }
    return () => { active = false; };
  }, [trimmedCode, language, plugin]);
  const parts = useMemo(() => {
    const known = highlight?.language === language && trimmedCode.startsWith(highlight.code) ? coloured(highlight, trimmedCode).tokens : null;
    const lines = linesOf(trimmedCode);
    return Array.from({ length: Math.ceil(lines.length / PART_LINES) }, (_, part) => {
      const at = part * PART_LINES, end = Math.min(lines.length, at + PART_LINES);
      const tokens = known?.slice(at, end);
      return { text: lines.slice(at, end).join("\n") + (end < lines.length ? "\n" : ""), tokens: tokens?.some((line) => line.some((token) => token.color !== "inherit")) ? tokens : null };
    });
  }, [trimmedCode, language, highlight]);
  // As Streamdown's own: while it is being written the block shows its end, unless the reader has scrolled away from it.
  const streaming = useContext(BeingWritten);
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useLayoutEffect(() => {
    if (streaming && atEnd.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [streaming, parts]);
  const drawn = parts.map((part, index) => {
    const lines = <Part key={index} {...part} mode={mode} context={context} links={links} />;
    // A box of its own, so that a change in one part does not lay out the lines of all others again.
    return parts.length > 1 ? <span key={index} className="block">{lines}</span> : lines;
  });
  if (inline) return <>{drawn}</>;
  if (!links) return <CodeBlockContainer dir="ltr" language={language}>
    <CodeBlockHeader language={language} />
    <div className="pointer-events-none sticky top-2 z-10 -mt-10 flex h-8 items-center justify-end">
      <div data-streamdown="code-block-actions" className="pointer-events-auto flex shrink-0 items-center gap-2 rounded-md border border-sidebar bg-sidebar/80 px-1.5 py-1 supports-[backdrop-filter]:bg-sidebar/70 supports-[backdrop-filter]:backdrop-blur"><CodeBlockCopyButton code={code} /></div>
    </div>
    <div ref={box} onScroll={({ currentTarget: el }) => { atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8; }}
      data-streamdown="code-block-body" data-language={language} style={{ maxHeight: BLOCK_HEIGHT }} className="overflow-y-auto overflow-x-auto rounded-md border border-border bg-background p-4 text-sm"><pre><code>{drawn}</code></pre></div>
  </CodeBlockContainer>;
  return <CodeBlockContainer language={language}>
    {/* Laid out as Streamdown lays out its own blocks, so app.css dresses this one the same. */}
    <CodeBlockHeader language={language} />
    <div className="flex items-center justify-end"><div data-streamdown="code-block-actions" className="flex"><CodeBlockCopyButton code={code} /></div></div>
    <pre className="max-h-96 overflow-auto px-4 py-3 font-mono text-code leading-relaxed select-text"><code>{drawn}</code></pre>
  </CodeBlockContainer>;
});
