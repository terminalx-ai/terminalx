import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import { cn } from "@/lib/cn";

const InsideActivityList = createContext(false);

/** A single scroll area for the whole expanded history, even with groups inside groups. */
export function ActivityList({ children, className, liveCount, testId }: {
  children: ReactNode;
  className: string;
  liveCount?: number;
  testId: string;
}) {
  const nested = useContext(InsideActivityList);
  const viewport = useRef<HTMLDivElement>(null);
  const following = useRef(true);

  // Only follow new activity. Opening a command to read its output must not jump to the end.
  useLayoutEffect(() => {
    const el = viewport.current;
    if (el && liveCount != null && following.current) el.scrollTop = el.scrollHeight;
  }, [liveCount]);

  if (nested) return <div className={className} data-testid={testId}>{children}</div>;
  return (
    <div
      ref={viewport}
      data-chat-scrollbox="activity"
      data-testid={testId}
      className={cn(className, "-mr-2 pr-2 scrollbar-visible")}
      onScroll={(event) => {
        const el = event.currentTarget;
        following.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 4;
      }}
    >
      <InsideActivityList.Provider value={true}>{children}</InsideActivityList.Provider>
    </div>
  );
}
