import { useLayoutEffect, useState, type ReactNode } from "react";
import { DropdownMenuContent } from "@/components/ui/menu";
import { AGENT_MODEL_MENU_CONTENT_CLASS } from "./AgentModelMenu";

/** The gap to the button and the margin kept to the window's edge, as `DropdownMenuContent` has them. */
const GAP = 4;
const EDGE = 12;
/** Below this the menu shows little more than its search field: only then is the other side worth it. */
const USABLE = 240;

export interface MenuPlacement {
  side: "top" | "bottom";
  maxHeight: number;
}

/** Above the button, as high as the window allows; below it only when above has no usable room and below has more. */
export function placeModelMenu(button: { top: number; bottom: number }, windowHeight: number, settled?: MenuPlacement["side"]): MenuPlacement {
  const above = Math.max(0, Math.floor(button.top - GAP - EDGE));
  const below = Math.max(0, Math.floor(windowHeight - button.bottom - GAP - EDGE));
  const side = settled ?? (above >= USABLE || above >= below ? "top" : "bottom");
  return { side, maxHeight: side === "top" ? above : below };
}

/**
 * The model menu of a composer, on the same side every time.
 *
 * Left to itself the menu opens below and flips above when it does not fit,
 * and what fits changes with the agent's number of models, the favourites and
 * the lines typed so far: the same button opened up one time and down the
 * next, or jumped across it when another agent was picked. Here the side comes
 * from the button's place alone, is kept while the menu is open, and the menu
 * is never taller than the room there, so there is nothing to flip.
 */
export function ComposerModelMenuContent({ children }: { children: ReactNode }) {
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const [placement, setPlacement] = useState<MenuPlacement | null>(null);

  useLayoutEffect(() => {
    // Radix names the menu after its button.
    const button = content && document.getElementById(content.getAttribute("aria-labelledby") ?? "");
    if (!button) {
      setPlacement(null);
      return;
    }
    const place = () => setPlacement((last) => {
      const next = placeModelMenu(button.getBoundingClientRect(), window.innerHeight, last?.side);
      return last && last.maxHeight === next.maxHeight ? last : next;
    });
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [content]);

  return (
    <DropdownMenuContent
      ref={setContent}
      align="start"
      side={placement?.side ?? "top"}
      sideOffset={GAP}
      collisionPadding={EDGE}
      className={AGENT_MODEL_MENU_CONTENT_CLASS}
      style={placement ? { maxHeight: `min(32rem, ${placement.maxHeight}px)` } : undefined}
    >
      {children}
    </DropdownMenuContent>
  );
}
