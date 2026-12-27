import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { usePairing } from "@/lib/pairing";
import { thisComputer } from "@/lib/platform";
import type { PairedDevice } from "@/types/pairing";
import { PairedDeviceRow, pairedDevices } from "./PairedDevices";
import { seenAt } from "./pairingText";

const REVIEWED_KEY = "raccoon.accountPhonesReviewed";

function wasReviewed(): boolean {
  try { return localStorage.getItem(REVIEWED_KEY) === "1"; } catch { return false; }
}

/** Phones the account let in before a new one was asked about: nobody at this computer ever said yes to them. Newest first. */
export function neverAskedAbout(devices: PairedDevice[]): PairedDevice[] {
  return pairedDevices(devices).filter((device) => device.provenance === "automatic" && !device.approvedAt)
    .sort((one, other) => Date.parse(other.createdAt) - Date.parse(one.createdAt));
}

/** The phones that came in without a question, each with its way out: shown until somebody says that they are theirs. */
export function AccountPhonesReview() {
  const pairing = usePairing();
  const privacy = useDataPrivacy();
  const [reviewed, setReviewed] = useState(wasReviewed);
  const mine = useRef<HTMLButtonElement>(null);
  const phones = neverAskedAbout(pairing.status.devices);
  if (reviewed || !pairing.ready || privacy.enabled || phones.length === 0) return null;
  const done = () => {
    try { localStorage.setItem(REVIEWED_KEY, "1"); } catch { /* Shown again at the next start. */ }
    setReviewed(true);
  };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) setReviewed(true); }}>
      <DialogContent width="max-w-[560px]" showClose={false} className="p-0" onOpenAutoFocus={(event) => { event.preventDefault(); mine.current?.focus(); }}>
        <div className="grid gap-1 px-5 pt-5 pb-3">
          <DialogTitle className="text-sm font-semibold">{phones.length === 1 ? "This phone is let in. Is it yours?" : "These phones are let in. All yours?"}</DialogTitle>
          <DialogDescription className="text-xs leading-[19px] text-muted-foreground">
            {phones.length === 1 ? "It" : "They"} came in with your account alone and can read and drive every session on {thisComputer}. From now on a new phone is asked about here first. Revoke any you don’t know.
          </DialogDescription>
        </div>
        <ul className="max-h-[50dvh] overflow-y-auto border-y border-hairline">
          {phones.map((device) => <PairedDeviceRow key={device.id} device={device} busy={pairing.busy} note={`Let in ${seenAt(device.createdAt)}`} />)}
        </ul>
        {pairing.status.lastError && <p role="alert" className="px-5 pt-3 text-xs text-destructive">{pairing.status.lastError}</p>}
        <div className="flex justify-end px-5 py-4">
          <Button ref={mine} size="sm" onClick={done}>{phones.length === 1 ? "It is mine" : "All mine"}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
