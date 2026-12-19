import { useEffect, useRef, type ReactNode } from "react";

/**
 * The page's own title row, as the dashboard draws its own. `focus` puts the keyboard focus on the title when the page
 * shows (after a hire, whose page is gone); `onFocused` says it was taken.
 */
export function BotsHeader({ title, note, focus = false, onFocused, children }: { title: ReactNode; note?: string; focus?: boolean; onFocused?: () => void; children?: ReactNode }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!focus) return;
    heading.current?.focus();
    onFocused?.();
  }, [focus, onFocused]);
  return (
    <header className="shrink-0 border-b border-hairline/70 px-6 pt-5 pb-4" data-testid="bots-header">
      <div className="mx-auto flex w-full max-w-5xl flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <div className="min-w-[min(100%,14rem)] flex-1">
          <h1 ref={heading} tabIndex={-1} className="text-xl font-semibold tracking-tight text-foreground outline-none">{title}</h1>
          {note && <p className="mt-1 truncate text-xs text-muted-foreground">{note}</p>}
        </div>
        {children && <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">{children}</div>}
      </div>
    </header>
  );
}
