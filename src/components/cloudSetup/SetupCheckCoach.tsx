import { useRef, type ReactNode } from "react";
import { returnFocusAfterKeyboardOnly } from "@/lib/focusReturn";
import { Popover as PopoverPrimitive } from "radix-ui";
import { Button } from "@/components/ui/button";
import { useSetupCheckCoach } from "@/lib/setupCheckDraft";

/**
 * Where the coach points: across Send, but at the top edge of the composer
 * box, so the card sits wholly above the box and never covers the message it
 * asks the person to send (12.07).
 */
export function coachAnchorRect(send: DOMRect, box: DOMRect | null | undefined): DOMRect {
  return new DOMRect(send.x, box ? box.top : send.top, send.width, 0);
}

/**
 * The coach mark over Send in the setup check's composer (12.07): the
 * message waiting there is the check, and nothing is sent until the person
 * sends it. "Got it" or sending puts it away for good.
 */
export function SetupCheckCoach({ tabId, children }: { tabId: string; children: ReactNode }) {
  const coach = useSetupCheckCoach(tabId);
  const send = useRef<HTMLSpanElement>(null);
  const anchor = useRef({
    getBoundingClientRect: () => {
      const element = send.current;
      if (!element) return new DOMRect();
      return coachAnchorRect(element.getBoundingClientRect(), element.closest("[data-composer-box]")?.getBoundingClientRect());
    },
    get contextElement() {
      return send.current ?? undefined;
    },
  });
  if (!coach.show) return <>{children}</>;
  return (
    <PopoverPrimitive.Root open>
      <PopoverPrimitive.Anchor virtualRef={anchor} />
      <span ref={send} className="inline-flex" onClickCapture={coach.dismiss}>
        {children}
      </span>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Content onCloseAutoFocus={returnFocusAfterKeyboardOnly}
          side="top"
          align="end"
          sideOffset={10}
          // The box grows as the message is edited; follow its top edge.
          updatePositionStrategy="always"
          onOpenAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={coach.dismiss}
          onInteractOutside={(event) => event.preventDefault()}
          data-testid="setup-check-coach"
          className="z-(--z-menu) w-72 rounded-xl bg-popover p-3.5 text-popover-foreground tx-elevated outline-none"
        >
          <div className="text-body font-medium">Send this to check your new computer</div>
          <p className="mt-0.5 text-support text-muted-foreground">The agent installs what's missing and runs each repo's tests. Edit the message first if you like.</p>
          <Button size="sm" variant="secondary" className="mt-2.5" onClick={coach.dismiss}>Got it</Button>
          <PopoverPrimitive.Arrow className="fill-popover" />
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Portal>
    </PopoverPrimitive.Root>
  );
}
