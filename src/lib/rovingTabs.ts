import type { KeyboardEvent } from "react";

/**
 * Arrow Left/Right, Home and End between the `role="tab"` items of a tab strip (WAI-ARIA tabs):
 * put it on the `role="tablist"` element. Focus moves; choosing stays with Enter or Space.
 */
export function onRovingTabKeyDown(event: KeyboardEvent<HTMLElement>) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const tabs = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')].filter((tab) => !tab.hasAttribute("disabled"));
  const current = (event.target as HTMLElement | null)?.closest<HTMLElement>('[role="tab"]');
  const at = current ? tabs.indexOf(current) : -1;
  if (at < 0 || !tabs.length) return;
  const to = event.key === "ArrowRight" ? (at + 1) % tabs.length
    : event.key === "ArrowLeft" ? (at - 1 + tabs.length) % tabs.length
      : event.key === "Home" ? 0
        : event.key === "End" ? tabs.length - 1
          : null;
  if (to === null) return;
  event.preventDefault();
  tabs[to].focus();
  tabs[to].scrollIntoView?.({ inline: "nearest", block: "nearest" });
}
