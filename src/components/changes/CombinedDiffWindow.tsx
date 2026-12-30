import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";

export const COMBINED_FILE_WINDOW_THRESHOLD = 12;
export const COMBINED_LINE_WINDOW_THRESHOLD = 200;
export const COMBINED_LINE_CHUNK = 40;
export const CombinedDiffViewport = createContext<RefObject<HTMLDivElement | null> | null>(null);

/** The wrapper remains a scroll/jump target. Only its contents are recycled;
 * measured heights include wrapped lines and expanded comment editors. */
export function CombinedDiffWindow({ enabled, estimate, initial = false, force = false, name, layoutKey = name, register, children }: {
  enabled: boolean;
  estimate: number;
  initial?: boolean;
  force?: boolean;
  name: string;
  layoutKey?: string;
  register?: (element: HTMLDivElement | null) => void;
  children: () => ReactNode;
}) {
  const viewport = useContext(CombinedDiffViewport);
  const element = useRef<HTMLDivElement>(null);
  const measured = useRef<{ key: string; height: number | null }>({ key: layoutKey, height: null });
  if (measured.current.key !== layoutKey) measured.current = { key: layoutKey, height: null };
  const [near, setNear] = useState(initial);
  const [focused, setFocused] = useState(false);
  const mounted = !enabled || near || force || focused;

  useEffect(() => {
    const el = element.current;
    const root = viewport?.current;
    if (!enabled || !el) return;
    if (typeof IntersectionObserver !== "undefined") {
      const observer = new IntersectionObserver((entries) => {
        setNear(entries.some((entry) => entry.isIntersecting));
      }, { root, rootMargin: "600px 0px" });
      observer.observe(el);
      return () => observer.disconnect();
    }
    // Also support webviews without IntersectionObserver. No layout (e.g.
    // a hidden pane) leaves the seed intact until it can be measured.
    const measure = () => {
      if (!root || !root.clientHeight) return;
      const rect = el.getBoundingClientRect();
      const bounds = root.getBoundingClientRect();
      setNear(rect.bottom >= bounds.top - 600 && rect.top <= bounds.bottom + 600);
    };
    measure();
    root?.addEventListener("scroll", measure, { passive: true });
    window.addEventListener("resize", measure);
    return () => { root?.removeEventListener("scroll", measure); window.removeEventListener("resize", measure); };
  }, [enabled, viewport]);

  useEffect(() => {
    const el = element.current;
    if (!mounted || !el) return;
    const height = el.getBoundingClientRect().height;
    if (height > 0) measured.current.height = height;
  }, [mounted, layoutKey]);

  useEffect(() => {
    const el = element.current;
    if (!mounted || !el || typeof ResizeObserver === "undefined") return;
    // ResizeObserver already tracks content growth/shrinkage across re-renders, so
    // it only needs to bind while mounted rather than re-subscribing per render.
    const observer = new ResizeObserver(() => {
      const height = el.getBoundingClientRect().height;
      if (height > 0) measured.current.height = height;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [mounted]);

  // Fallback for environments without ResizeObserver: keep dynamic height changes
  // (inline comments, expanded context gaps, chunked lines) measured after commits.
  useEffect(() => {
    if (typeof ResizeObserver !== "undefined") return;
    const el = element.current;
    if (!mounted || !el) return;
    const height = el.getBoundingClientRect().height;
    if (height > 0) measured.current.height = height;
  });

  useEffect(() => {
    const el = element.current;
    if (!focused || !el || typeof MutationObserver === "undefined") return;
    // An existing comment can be edited without a range selection. Preserve
    // its local draft even after focus moves away, until Save or Cancel removes
    // the composer. Merely rendering a saved comment does not pin the chunk.
    const observer = new MutationObserver(() => {
      if (!el.querySelector("textarea") && !el.contains(document.activeElement)) setFocused(false);
    });
    observer.observe(el, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [focused]);

  return <div
    ref={(el) => { element.current = el; register?.(el); }}
    data-combined-window={name}
    onFocusCapture={() => setFocused(true)}
    onBlurCapture={(event) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null) && !event.currentTarget.querySelector("textarea")) setFocused(false);
    }}
  >
    {mounted ? children() : <div aria-hidden="true" data-combined-placeholder={name} style={{ height: measured.current.height ?? estimate }} />}
  </div>;
}

/** Chunking bounds both DOM and React work for one enormous hunk. Every chunk
 * gets its own measured placeholder, rather than assuming fixed-height lines. */
export function CombinedDiffLines<T>({ lines, renderLine, enabled, name, first = false, pin }: {
  lines: readonly T[];
  renderLine: (line: T, index: number) => ReactNode;
  enabled: boolean;
  name: string;
  first?: boolean;
  pin?: (line: T) => boolean;
}) {
  if (!enabled) return <>{lines.map(renderLine)}</>;
  const chunks: ReactNode[] = [];
  for (let start = 0; start < lines.length; start += COMBINED_LINE_CHUNK) {
    const offset = start;
    const chunk = lines.slice(start, start + COMBINED_LINE_CHUNK);
    chunks.push(<CombinedDiffWindow key={start} name={`${name}:${start}`} enabled estimate={chunk.length * 20}
      initial={first && start === 0} force={!!pin && chunk.some(pin)}>
      {() => chunk.map((line, index) => renderLine(line, offset + index))}
    </CombinedDiffWindow>);
  }
  return <>{chunks}</>;
}
