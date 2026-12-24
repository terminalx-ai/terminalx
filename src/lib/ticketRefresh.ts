import { useEffect } from "react";

/** How often tickets on screen are read again: their phases change, and new ones come, without anybody here doing anything. */
export const TICKETS_REFRESH_MS = 30_000;

/** Calls `read` again and again while `on`, and not while the window is hidden. */
export function useTicketRefresh(on: boolean, read: () => Promise<void>): void {
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => { if (!document.hidden) void read(); }, TICKETS_REFRESH_MS);
    return () => clearInterval(timer);
  }, [on, read]);
}
