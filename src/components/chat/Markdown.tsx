import { PrivacyImage } from "@/components/ui/privacy-image";
import { cloneElement, isValidElement, memo, useEffect, useMemo, useRef, useState, useSyncExternalStore, type AnchorHTMLAttributes, type ReactElement, type ReactNode } from "react";
import { defaultRehypePlugins, defaultRemarkPlugins, Streamdown, type ExtraProps } from "streamdown";
import { createCodePlugin, type CodeHighlighterPlugin } from "@streamdown/code";
import "streamdown/styles.css";
import { isCommonShikiLang, normalizeShikiLang } from "@/lib/shikiLanguages";
import { shikiThemesFor, type CodeThemeId } from "@/lib/codeThemes";
import { linesOf, LONG_LINES, StopsColouring, withOwnStore } from "@/lib/codeHighlight";
import { cn } from "@/lib/cn";
import { getPrefs, subscribePrefs } from "@/lib/prefs";
import { useTheme } from "@/lib/theme";
import { chunkStreamIncremental, type ChunkStreamState } from "@/lib/markdownChunks";
import { ChatLink, chatLinkComponent } from "./ChatLink";
import { originalChatHref, parseChatLink, routeMarkdownLinks, type ChatLinkContext } from "@/lib/chatLinks";
import { hasTextLink } from "@terminalx/portable/textLinks";
import { withoutPartialCodexFileCitation } from "@terminalx/portable/codexCitations";
import { completeStreamingMarkdown, remarkCodexFileCitations } from "@/lib/codexCitations";
import { LinkedText } from "./LinkedText";
import { MarkdownTable } from "./MarkdownTable";
import { BeingWritten, BLOCK_HEIGHT, LinkedCode } from "./LinkedCode";
import { StepResultRow } from "./StepResultRow";
import { parseStepResult } from "@/lib/stepResult";
import { openImageViewer } from "@/lib/imageViewer";
import { openPanelImage } from "@/lib/editors";
import { projectImagePath, type ProjectImages } from "@/lib/projectImages";

function wrapCodePlugin(base: CodeHighlighterPlugin): CodeHighlighterPlugin {
  const langs = base.getSupportedLanguages().filter((lang) => isCommonShikiLang(lang));
  return {
    ...base,
    supportsLanguage(language) {
      return isCommonShikiLang(language) && base.supportsLanguage(language);
    },
    getSupportedLanguages() {
      return langs;
    },
    highlight(options, callback) {
      if (!isCommonShikiLang(options.language)) {
        return base.highlight({ ...options, language: "text" as never }, callback);
      }
      const normalized = normalizeShikiLang(options.language) as typeof options.language;
      return base.highlight({ ...options, language: normalized }, callback);
    },
  };
}

export const codePlugin: CodeHighlighterPlugin = wrapCodePlugin(withOwnStore(createCodePlugin({ themes: ["github-light", "github-dark"] })));
const themedCodePlugins = new Map<CodeThemeId, CodeHighlighterPlugin>([["den", codePlugin]]);
const themedStreamdownPlugins = new Map<CodeThemeId, { code: CodeHighlighterPlugin }>([["den", { code: codePlugin }]]);
const STREAMDOWN_CONTROLS = { code: { copy: true, download: false }, table: true, mermaid: false } as const;
const STREAMDOWN_LINK_SAFETY = { enabled: false } as const;

function codePluginFor(codeTheme: CodeThemeId): CodeHighlighterPlugin {
  const existing = themedCodePlugins.get(codeTheme);
  if (existing) return existing;
  const created = wrapCodePlugin(withOwnStore(createCodePlugin({ themes: shikiThemesFor(codeTheme) })));
  themedCodePlugins.set(codeTheme, created);
  return created;
}

/** Render an expanded command using the chat code theme, without a second toolbar. */
export function ShellCommandText({ command, context }: { command: string; context?: ChatLinkContext }) {
  const { resolvedMode } = useTheme();
  const codeTheme = useSyncExternalStore(subscribePrefs, () => getPrefs().codeTheme, () => getPrefs().codeTheme);
  if (command.length > 16_384) return <LinkedText text={command} context={context} />;
  return <LinkedCode inline code={command} language="shellscript" mode={resolvedMode} plugin={codePluginFor(codeTheme)} context={context} />;
}

function streamdownPluginsFor(codeTheme: CodeThemeId): { code: CodeHighlighterPlugin } {
  const existing = themedStreamdownPlugins.get(codeTheme);
  if (existing) return existing;
  const created = { code: codePluginFor(codeTheme) };
  themedStreamdownPlugins.set(codeTheme, created);
  return created;
}
// Codex file citations (#776) become links with or without a workspace; with one, every other link is routed too.
const citedRemarkPlugins = [...Object.values(defaultRemarkPlugins), remarkCodexFileCitations];
const routedRemarkPlugins = [...citedRemarkPlugins, routeMarkdownLinks];

// S-22: Strip raw HTML media/embed tags that bypass `img` overrides and Data Privacy Mode
// (e.g. `<picture><source srcset="https://...">`, `<video>`, `<audio>`, `<iframe>`).
const BLOCKED_HTML_TAGS = new Set([
  "picture",
  "source",
  "video",
  "audio",
  "track",
  "iframe",
  "object",
  "embed",
  "applet",
  "base",
  "link",
  "meta",
  "style",
  "form",
  "svg",
  "math",
]);

const BLOCKED_HTML_ATTRS = new Set(["srcset", "srcSet", "poster", "ping", "background"]);

type HastNode = {
  type?: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

function stripUnsafeMediaNodes() {
  const filter = (nodes: HastNode[]): HastNode[] => {
    const out: HastNode[] = [];
    for (const node of nodes) {
      if (node.type === "element" && typeof node.tagName === "string" && BLOCKED_HTML_TAGS.has(node.tagName.toLowerCase())) {
        continue;
      }
      if (node.properties) {
        for (const attr of Object.keys(node.properties)) {
          if (BLOCKED_HTML_ATTRS.has(attr) || BLOCKED_HTML_ATTRS.has(attr.toLowerCase())) {
            delete node.properties[attr];
          }
        }
      }
      if (Array.isArray(node.children)) {
        node.children = filter(node.children);
      }
      out.push(node);
    }
    return out;
  };
  return (tree: HastNode) => {
    if (Array.isArray(tree.children)) {
      tree.children = filter(tree.children);
    }
  };
}

function buildHardenedRehypePlugins() {
  const rawPlugin = defaultRehypePlugins.raw;
  const sanitizeEntry = defaultRehypePlugins.sanitize;
  const hardenEntry = defaultRehypePlugins.harden;
  let hardenedSanitize = sanitizeEntry;
  if (Array.isArray(sanitizeEntry) && sanitizeEntry.length >= 2 && sanitizeEntry[1] && typeof sanitizeEntry[1] === "object") {
    const schema = sanitizeEntry[1] as { tagNames?: string[]; strip?: string[]; attributes?: Record<string, unknown[]> };
    const filteredTagNames = (schema.tagNames ?? []).filter((tag) => !BLOCKED_HTML_TAGS.has(tag.toLowerCase()));
    const mergedStrip = Array.from(new Set([...(schema.strip ?? []), ...BLOCKED_HTML_TAGS]));
    const filteredAttributes: Record<string, unknown[]> = {};
    for (const [key, list] of Object.entries(schema.attributes ?? {})) {
      if (BLOCKED_HTML_TAGS.has(key.toLowerCase())) continue;
      filteredAttributes[key] = Array.isArray(list)
        ? list.filter((entry) => {
            const name = Array.isArray(entry) ? String(entry[0] ?? "") : String(entry ?? "");
            return !BLOCKED_HTML_ATTRS.has(name.toLowerCase());
          })
        : list;
    }
    hardenedSanitize = [
      sanitizeEntry[0],
      {
        ...schema,
        tagNames: filteredTagNames,
        strip: mergedStrip,
        attributes: filteredAttributes,
      },
    ];
  }
  return [rawPlugin, hardenedSanitize, stripUnsafeMediaNodes, hardenEntry].filter(Boolean);
}

const hardenedRehypePlugins = buildHardenedRehypePlugins();

/** The element a project's own picture becomes: only `ProjectImage` draws it, and it carries a path, never an address the web view could load. */
const PROJECT_IMAGE = "project-image";

/** A `<picture>` is dropped whole with its sources, so the picture inside it is taken out first. */
function unwrapPictures() {
  const walk = (node: HastNode) => {
    node.children = node.children?.flatMap((child) => (child.tagName === "picture" ? child.children?.filter((inner) => inner.tagName === "img") ?? [] : [child]));
    node.children?.forEach(walk);
  };
  return walk;
}

/** After the page is made safe: its pictures from the project get their path, and its links to project files are plain words, as `webLinksOnly` draws them. */
function markProjectImages({ page }: { page: string }) {
  const walk = (node: HastNode) => {
    const { src, href, alt, width } = node.properties ?? {};
    if (node.tagName === "img" && typeof src === "string") {
      const path = projectImagePath(src, page);
      if (path) {
        node.tagName = PROJECT_IMAGE;
        node.properties = { path, alt, width };
      }
    } else if (node.tagName === "a" && typeof href === "string" && !/^(#|\/\/|[a-z][a-z\d+.-]*:)/i.test(href)) {
      node.tagName = "span";
      node.properties = {};
    }
    node.children?.forEach(walk);
  };
  return walk;
}

function projectRehypePlugins(page: string) {
  const [raw, ...rest] = hardenedRehypePlugins;
  const harden = rest.pop();
  // The page is an option, not a closure: Streamdown keeps its processors by each plugin's name and options.
  return [raw, unwrapPictures, ...rest, [markProjectImages, { page }], harden] as typeof hardenedRehypePlugins;
}

/** Loopback hosts must never be fetched via Markdown `<img>` (prevents blind GET SSRF). */
function isLoopbackImageUrl(src: string): boolean {
  try {
    const url = new URL(src);
    const host = url.hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1" || host === "0.0.0.0" || host.endsWith(".localhost");
  } catch {
    return true;
  }
}

const dropElement = () => null;

type MdNode = { type: string; children?: MdNode[] };
/** Drops raw HTML from the Markdown tree, so nothing in it is drawn or loaded (Streamdown ignores `skipHtml`). */
function remarkDropHtml() {
  const prune = (node: MdNode) => {
    if (!node.children) return;
    node.children = node.children.filter((child) => child.type !== "html");
    node.children.forEach(prune);
  };
  return (tree: MdNode) => prune(tree);
}
const textOnlyRemarkPlugins = [...citedRemarkPlugins, remarkDropHtml];
const routedTextOnlyRemarkPlugins = [...routedRemarkPlugins, remarkDropHtml];

const Block = memo(function Block({ text, streaming, mode, codeTheme, linkContext, remoteImages = false, webLinksOnly = false, rawHtml = true, projectImages }: { projectImages?: ProjectImages; remoteImages?: boolean; webLinksOnly?: boolean; rawHtml?: boolean; text: string; streaming: boolean; mode: string; codeTheme: CodeThemeId; linkContext?: ChatLinkContext }) {
  // Streamdown would complete unfinished Markdown itself; done here, it leaves Codex file citations whole (#776).
  const source = useMemo(() => (streaming ? completeStreamingMarkdown(text) : text), [text, streaming]);
  const activeCodePlugin = useMemo(() => codePluginFor(codeTheme), [codeTheme]);
  const activeShikiThemes = useMemo(() => shikiThemesFor(codeTheme), [codeTheme]);
  const components = useMemo(() => ({
    a: webLinksOnly ? (props: AnchorHTMLAttributes<HTMLAnchorElement> & ExtraProps) => {
      if (parseChatLink(originalChatHref(props.href ?? "")).kind !== "web") return <span>{props.children}</span>;
      return <ChatLink {...props} context={linkContext} />;
    } : chatLinkComponent(linkContext),
    table: MarkdownTable,
    // Defense-in-depth: block raw HTML media/embed tags at the React component boundary too.
    picture: dropElement,
    source: dropElement,
    video: dropElement,
    audio: dropElement,
    iframe: dropElement,
    object: dropElement,
    embed: dropElement,
    // A picture on this computer is drawn under the message (ChatMedia); the web view cannot load its path.
    img: ({ src, alt }: { src?: string | Blob; alt?: string }) => {
      if (typeof src !== "string") return null;
      if (/^data:image\//i.test(src)) return <ViewableImage src={src} alt={alt} linkContext={linkContext} />;
      if (/^https?:/i.test(src)) {
        if (!remoteImages || isLoopbackImageUrl(src)) return <span>{alt || "Remote image"} (image blocked)</span>;
        return <ViewableImage src={src} alt={alt} linkContext={linkContext} />;
      }
      return null;
    },
    ...(projectImages && {
      [PROJECT_IMAGE]: ({ path, alt, width }: Record<string, unknown> & ExtraProps) => (
        <ProjectImage images={projectImages} path={String(path)} alt={typeof alt === "string" ? alt : undefined} width={typeof width === "number" || typeof width === "string" ? width : undefined} linkContext={linkContext} />
      ),
    }),
    // Untrusted code stays literal instead of turning file: URLs into actions.
    inlineCode: ({ children }: { children?: ReactNode }) => <code>{webLinksOnly ? children : <LinkedText text={String(children ?? "")} context={linkContext} />}</code>,
    pre: ({ children }: { children?: ReactNode }) => {
      if (!isValidElement(children)) return children;
      const child = children as ReactElement<{ children?: ReactNode; className?: string; "data-block"?: string }>;
      const code = typeof child.props.children === "string" ? child.props.children : "";
      const language = child.props.className?.match(/language-([^\s]+)/)?.[1] ?? "text";
      // A step's result pasted as JSON reads as the step, not as a block of JSON.
      const step = !webLinksOnly && (language === "json" || language === "text") ? parseStepResult(code) : null;
      if (step) return <StepResultRow result={step} linkContext={linkContext} />;
      const links = !webLinksOnly && hasTextLink(code);
      return <>
        {links || linesOf(code.trimEnd()).length > LONG_LINES
          ? <LinkedCode code={code} language={language} mode={mode} plugin={activeCodePlugin} context={linkContext} links={links} />
          : cloneElement(child, { "data-block": "true" })}
        <StopsColouring code={code.trimEnd()} />
      </>;
    },
  }), [linkContext, mode, remoteImages, webLinksOnly, activeCodePlugin, projectImages]);
  const rehypePlugins = useMemo(() => (projectImages ? projectRehypePlugins(projectImages.page) : hardenedRehypePlugins), [projectImages]);
  const activePlugins = useMemo(() => streamdownPluginsFor(codeTheme), [codeTheme]);
  const remarkPlugins = !rawHtml
    ? (linkContext ? routedTextOnlyRemarkPlugins : textOnlyRemarkPlugins)
    : linkContext
      ? routedRemarkPlugins
      : citedRemarkPlugins;
  return (
    <div className="prose-chat select-text" data-mode={mode}><BeingWritten value={streaming}>
      <Streamdown
        mode={streaming ? "streaming" : "static"}
        isAnimating={streaming}
        parseIncompleteMarkdown={false}
        plugins={activePlugins}
        shikiTheme={activeShikiThemes}
        // Code reads as the answer gives it: no line numbers, and one labelled Copy rather than download and copy icons.
        controls={STREAMDOWN_CONTROLS}
        lineNumbers={false}
        components={components}
        rehypePlugins={rehypePlugins}
        remarkPlugins={remarkPlugins}
        linkSafety={STREAMDOWN_LINK_SAFETY}
        codeBlockMaxHeight={BLOCK_HEIGHT}
      >
        {source}
      </Streamdown>
    </BeingWritten></div>
  );
});

/**
 * Assistant prose. Streaming text keeps incomplete markdown parseable, and
 * holds back a Codex file citation until its marker is whole; the committed
 * block re-renders in static mode. Routed links retain their originating
 * session and workspace context.
 */
/**
 * An image in a reply, inline as Markdown draws it, that opens the image viewer. Not a button: it may sit inside a
 * link (a badge), where a button is invalid; there the click is the link's, and the viewer stays out of it.
 */
function ViewableImage({ src, alt, width, linkContext }: { src: string; alt?: string; width?: number | string; linkContext?: ChatLinkContext }) {
  const view = (event: { currentTarget: HTMLElement; preventDefault: () => void }) => {
    if (event.currentTarget.closest("a")) return;
    event.preventDefault();
    if (linkContext?.sessionId && !linkContext.sessionId.startsWith("checkout:")) {
      openPanelImage(linkContext.sessionId, {
        src,
        name: alt || "Image",
        root: linkContext.fileRoot ?? linkContext.cwd,
        source: linkContext.fileSourceKey,
      });
      return;
    }
    openImageViewer([{ src, name: alt || "Image" }]);
  };
  return (
    <PrivacyImage
      src={src}
      alt={alt ?? ""}
      width={width}
      role="button"
      tabIndex={0}
      aria-label={`View ${alt || "image"}`}
      onClick={view}
      onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") view(event); }}
      // A page that sets a width means it; held to a height as well, the picture would be squeezed.
      className={cn("inline-block max-w-full cursor-zoom-in rounded-lg [a_&]:cursor-pointer", width == null && "max-h-96")}
    />
  );
}

/** A picture kept in the project, read when it is drawn. One that is missing or cannot be read is said by its description. */
function ProjectImage({ images, path, alt, width, linkContext }: { images: ProjectImages; path: string; alt?: string; width?: number | string; linkContext?: ChatLinkContext }) {
  const [src, setSrc] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let current = true;
    setSrc(undefined);
    images.load(path).then((found) => { if (current) setSrc(found); }, () => { if (current) setSrc(null); });
    return () => { current = false; };
  }, [images, path]);
  if (src) return <ViewableImage src={src} alt={alt} width={width} linkContext={linkContext} />;
  return src === null ? <span className="text-muted-foreground">{alt || path} (picture not found)</span> : null;
}

/**
 * Direct code-block renderer for an active streaming top-level open code fence.
 * Bypasses `remend` and `<Streamdown>` (remark + rehype + sanitize + harden) while
 * the code body grows, rendering via `LinkedCode`'s memoised 50-line parts and
 * scanning only newly appended lines for links in O(delta). Once the closing fence
 * arrives, `Markdown` hands the settled block back to `<Block>` for identical static
 * rendering.
 */
const StreamingCodeBlock = memo(function StreamingCodeBlock({
  code,
  language,
  mode,
  codeTheme,
  linkContext,
  webLinksOnly = false,
}: {
  code: string;
  language: string;
  mode: string;
  codeTheme: CodeThemeId;
  linkContext?: ChatLinkContext;
  webLinksOnly?: boolean;
}) {
  const activeCodePlugin = useMemo(() => codePluginFor(codeTheme), [codeTheme]);
  const linkScanRef = useRef<{
    code: string;
    language: string;
    scannedNewlinePos: number;
    hasConfirmedLink: boolean;
  }>({ code: "", language: "", scannedNewlinePos: 0, hasConfirmedLink: false });

  const links = useMemo(() => {
    if (webLinksOnly) return false;
    const prev = linkScanRef.current;
    const isAppend =
      prev.language === language &&
      code.length >= prev.code.length &&
      code.slice(0, prev.code.length) === prev.code;

    let hasConfirmedLink = isAppend ? prev.hasConfirmedLink : false;
    let hasLink = hasConfirmedLink;
    const lastNl = code.lastIndexOf("\n");
    const nextScannedNewlinePos = lastNl >= 0 ? lastNl + 1 : 0;

    if (!hasConfirmedLink) {
      const scanFrom = isAppend ? prev.scannedNewlinePos : 0;
      const tail = scanFrom === 0 ? code : code.slice(scanFrom);
      if (hasTextLink(tail)) {
        hasLink = true;
        // Confirm links only on completed lines (before the final `\n`) so an
        // incomplete token at EOF (e.g. `me@example.co` -> `me@example.comfoo`)
        // cannot lock in a false positive.
        if (lastNl >= scanFrom && hasTextLink(code.slice(scanFrom, lastNl + 1))) {
          hasConfirmedLink = true;
        }
      }
    }

    linkScanRef.current = {
      code,
      language,
      scannedNewlinePos: nextScannedNewlinePos,
      hasConfirmedLink,
    };
    return hasLink;
  }, [code, language, webLinksOnly]);

  const trimmedCode = useMemo(() => code.trimEnd(), [code]);
  return (
    <div className="prose-chat select-text" data-mode={mode}>
      <div>
        <BeingWritten value={true}>
          <LinkedCode code={code} language={language || "text"} mode={mode} plugin={activeCodePlugin} context={linkContext} links={links} />
          <StopsColouring code={trimmedCode} />
        </BeingWritten>
      </div>
    </div>
  );
});

export const Markdown = memo(function Markdown({
  text,
  streaming,
  className,
  linkContext,
  remoteImages,
  webLinksOnly,
  rawHtml,
  projectImages,
}: {
  text: string;
  streaming?: boolean;
  className?: string;
  linkContext?: ChatLinkContext;
  /** Disable network image loads for prose authored by other people, e.g. PR bodies. */
  remoteImages?: boolean;
  /** Untrusted repository prose may link to websites, never local files or applications. */
  webLinksOnly?: boolean;
  /**
   * Raw HTML in the Markdown is drawn (the default) or dropped from the tree
   * before it is drawn. Dropped for pages other people publish:
   * `<picture><source srcset>` and the like would load from the network
   * past `remoteImages`.
   */
  rawHtml?: boolean;
  /** For a page of a project: draws the pictures kept in that project. Keep it the same object between renders. */
  projectImages?: ProjectImages;
}) {
  const { resolvedMode } = useTheme();
  const codeTheme = useSyncExternalStore(subscribePrefs, () => getPrefs().codeTheme, () => getPrefs().codeTheme);
  const shown = useMemo(() => (streaming ? withoutPartialCodexFileCitation(text) : text), [text, streaming]);
  // Preserve settled chunk boundaries when streaming completes so React never
  // unmounts and re-parses/re-highlights settled <Block>s on `streaming: true -> false`.
  const streamedFirstChunk = useRef<string | null>(null);
  const chunkState = useRef<ChunkStreamState | null>(null);
  const keepChunked = !!streaming || (streamedFirstChunk.current !== null && shown.startsWith(streamedFirstChunk.current));
  const { chunks, openFence } = useMemo(() => {
    if (!keepChunked) {
      chunkState.current = null;
      return { chunks: [shown], openFence: null };
    }
    const next = chunkStreamIncremental(shown, chunkState.current);
    chunkState.current = next.state;
    return { chunks: next.chunks, openFence: streaming ? next.openFence : null };
  }, [shown, keepChunked, streaming]);
  if (streaming && chunks.length > 1) {
    streamedFirstChunk.current = chunks[0];
  } else if (!keepChunked) {
    streamedFirstChunk.current = null;
  }
  // Settled chunks never change, so their index is a stable identity and
  // the memoised Block skips them; only the tail re-parses per delta and
  // flips `streaming` to false on completion. When a top-level code fence is
  // open while streaming, render the settled prose prefix once and stream the
  // growing code directly through `StreamingCodeBlock`.
  const last = chunks.length - 1;
  return (
    <div className={className}>
      {chunks.map((c, i) => {
        if (i === last && openFence) {
          return openFence.proseBefore.trim().length > 0 ? (
            <Block key={i} text={openFence.proseBefore} streaming={false} mode={resolvedMode} codeTheme={codeTheme} linkContext={linkContext} remoteImages={remoteImages} webLinksOnly={webLinksOnly} rawHtml={rawHtml} projectImages={projectImages} />
          ) : null;
        }
        return (
          <Block key={i} text={c} streaming={!!streaming && i === last} mode={resolvedMode} codeTheme={codeTheme} linkContext={linkContext} remoteImages={remoteImages} webLinksOnly={webLinksOnly} rawHtml={rawHtml} projectImages={projectImages} />
        );
      })}
      {openFence && (
        <StreamingCodeBlock
          key={`open-fence-${openFence.fenceStart}`}
          code={openFence.code}
          language={openFence.language}
          mode={resolvedMode}
          codeTheme={codeTheme}
          linkContext={linkContext}
          webLinksOnly={webLinksOnly}
        />
      )}
    </div>
  );
});
