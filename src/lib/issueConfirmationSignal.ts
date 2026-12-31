import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/**
 * Lightweight listener that stays true once an issue confirmation request has
 * been observed, letting `App.tsx` defer loading `IssueConfirmation` (and its
 * `streamdown` Markdown renderer) until a request actually arrives.
 */
export function useIssueConfirmationNeeded(): boolean {
  const [needed, setNeeded] = useState(false);

  useEffect(() => {
    if (needed) return;
    let disposed = false;
    const check = async () => {
      try {
        const pending = await invoke<unknown>("issue_confirmation_pending");
        if (!disposed && pending) setNeeded(true);
      } catch {
        // Outside Tauri or before backend readiness: stay idle until an event arrives.
      }
    };
    const unlisten = listen("issue-confirmation-changed", () => {
      if (!disposed) setNeeded(true);
    });
    void unlisten.then(() => {
      if (!disposed) void check();
    }).catch(() => {});
    return () => {
      disposed = true;
      void unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [needed]);

  return needed;
}
