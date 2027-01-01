import { useState } from "react";
import { Smartphone, TabletSmartphone } from "@/icons";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { cn } from "@/lib/cn";
import { disconnectDevice, revokePairing, usePairing } from "@/lib/pairing";
import type { PairedDevice } from "@/types/pairing";
import { deviceStatus } from "./pairingText";

/** Devices still paired with this Mac: revoked ones are kept by the registry only as a record. */
export function pairedDevices(devices: PairedDevice[]): PairedDevice[] {
  return devices.filter((device) => !device.revokedAt);
}

function isTablet(device: PairedDevice): boolean {
  return /ipad|tablet/i.test(`${device.label} ${device.platform}`);
}

/** One paired device: name, how it is (or was last) connected, its fingerprint, and what can be done to it. */
export function PairedDeviceRow({ device, busy, note }: { device: PairedDevice; busy: boolean; /** Said before how it is connected. */ note?: string }) {
  const Icon = isTablet(device) ? TabletSmartphone : Smartphone;
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  return (
    <li data-testid="paired-device" className="group/row flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 py-2">
      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1 basis-40">
        <div className="truncate text-body">{device.label}</div>
        <div className="truncate text-support text-muted-foreground">
          {note && <span>{note} · </span>}<span className={cn(device.connection && "text-success")}>{deviceStatus(device)}</span>
        </div>
        {device.fingerprint ? (
          <div className="truncate font-mono text-code text-faint" aria-label={`Fingerprint ${device.fingerprint}`}>{device.fingerprint}</div>
        ) : (
          <div className="text-support text-faint">No fingerprint yet</div>
        )}
      </div>
      {device.connection && (
        <Button variant="ghost" size="xs" className="shrink-0" aria-label={`Disconnect ${device.label}`} disabled={busy} onClick={() => void disconnectDevice(device.id)}>
          Disconnect
        </Button>
      )}
      <Button variant="ghost" size="xs" className="shrink-0" aria-label={`Revoke ${device.label}`} disabled={busy} onClick={() => setConfirmRevoke(true)}>
        Revoke
      </Button>
      <ConfirmDialog
        open={confirmRevoke}
        title={`Revoke ${device.label}?`}
        action="Revoke"
        destructive
        busy={busy}
        onAction={() => {
          setConfirmRevoke(false);
          void revokePairing(device.id);
        }}
        onCancel={() => setConfirmRevoke(false)}
      >
        This device will lose access to this computer until you pair it again.
      </ConfirmDialog>
    </li>
  );
}

/** The paired devices, or a line saying there are none. Whoever shows them gives the heading. */
export function PairedDeviceList({ className }: { className?: string }) {
  const pairing = usePairing();
  const devices = pairedDevices(pairing.status.devices);
  if (devices.length === 0) return <p className={cn("text-support text-muted-foreground", className)}>No paired devices</p>;
  return (
    <ul className={className} aria-label="Paired devices">
      {devices.map((device) => <PairedDeviceRow key={device.id} device={device} busy={pairing.busy} />)}
    </ul>
  );
}
