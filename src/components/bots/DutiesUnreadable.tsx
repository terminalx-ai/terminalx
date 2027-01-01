import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Notice } from "@/components/ui/page";
import { refreshAutomations, useAutomationStore } from "@/lib/automations";

/** Duties that could not be read are not none: why, and a way to try again. Nothing while they can be read. */
export function DutiesUnreadable({ className }: { className?: string }) {
  const { error } = useAutomationStore();
  const [reading, setReading] = useState(false);
  if (!error) return null;
  const again = () => {
    setReading(true);
    // What fails again is said by the store.
    void refreshAutomations().catch(() => {}).finally(() => setReading(false));
  };
  return (
    <div className={className} data-testid="duties-unreadable">
      <Notice tone="failed" title="The duties cannot be read" action={<Button variant="secondary" size="sm" busy={reading} onClick={again}>Try again</Button>}>
        <span className="break-words">{error}</span>
      </Notice>
    </div>
  );
}
