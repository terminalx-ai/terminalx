import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/controls";
import { Notice } from "@/components/ui/page";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { closeBypass, useDialogs } from "@/lib/dialogs";
import { BYPASS_MODE, bypassEffect, modeLabel } from "@/lib/models";
import { setPrefs } from "@/lib/prefs";
import { useSessionStore } from "@/lib/sessions";

/**
 * The one permission mode that is not just a preference. Picking it hands the
 * agent the reader's own access with nothing left to stop it, so the choice is
 * spelled out in that agent's own terms — the flag it is launched with, and
 * what that flag switches off — before it takes effect.
 *
 * Asked once. "Don't ask again" is a preference because the reader who works
 * this way every day should not be made to click through it every day.
 */
export function BypassDialog() {
  const { bypass } = useDialogs();
  const store = useSessionStore();
  const [dontAsk, setDontAsk] = useState(false);

  useEffect(() => {
    if (bypass) setDontAsk(false);
  }, [bypass]);

  if (!bypass) return null;
  const { flag, effect } = bypassEffect(bypass.harness);
  const name = store.harnesses.find((h) => h.id === bypass.harness)?.name ?? "the agent";

  const go = () => {
    if (dontAsk) setPrefs({ bypassConfirmed: true });
    bypass.confirm();
    closeBypass();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && closeBypass()}>
      <DialogContent width="max-w-[30rem]">
        <DialogHeader>
          <DialogTitle>Let {name} run without asking?</DialogTitle>
          <DialogDescription>{effect}</DialogDescription>
        </DialogHeader>

        <Notice tone="attention">
          Use it in a workspace you could throw away, not in a checkout you would miss. The tab starts with <span className="font-mono text-foreground">{flag}</span>.
        </Notice>

        <Checkbox checked={dontAsk} onChange={setDontAsk} label="Don’t ask again" className="mt-4 gap-2">Don’t ask again</Checkbox>

        <DialogFooter>
          <Button variant="ghost" onClick={closeBypass}>
            Cancel
          </Button>
          <Button variant="danger" onClick={go}>
            {modeLabel(BYPASS_MODE)}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
