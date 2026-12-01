import { AlertCircle, Loader2, RefreshCw, Smartphone } from "@/icons";
import { isMac, thisComputer } from "@/lib/platform";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { PairedDeviceList } from "@/components/pairing/PairedDevices";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { openPairPhone, setGuestsMayApprove, setKeepAwake, setRemoteControl, usePairing } from "@/lib/pairing";
import { PrivacyEmptyState } from "./DataPrivacySettings";
import { RegisteredSetting } from "./settingsRegistry";

export function DevicesTab() {
  return useDataPrivacy().enabled ? <PrivacyEmptyState /> : <DevicesTabContent />;
}

function DevicesTabContent() {
  const pairing = usePairing();

  if (!pairing.ready) {
    return (
      <div className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" /> Loading devices…
      </div>
    );
  }

  const { remoteControl, keepAwake, guestsMayApprovePermissions } = pairing.status;

  return (
    <div className="flex flex-col gap-6">
      <div>
        <RegisteredSetting
          setting="devices.remoteControl"
          control={
            <Switch
              aria-label="Allow remote control"
              checked={remoteControl}
              disabled={pairing.remoteControlPending}
              onCheckedChange={(enabled) => void setRemoteControl(enabled)}
            />
          }
        />

        {pairing.remoteControlError && (
          <div
            role="alert"
            data-testid="remote-control-error"
            className="mt-2 flex items-start justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2.5 text-xs"
          >
            <div className="flex min-w-0 items-start gap-2">
              <AlertCircle className="mt-0.5 size-3.5 shrink-0 text-destructive" aria-hidden />
              <div className="min-w-0">
                <div className="font-medium text-foreground">Couldn't turn remote control on. Try again.</div>
                <p className="mt-0.5 text-muted-foreground">{pairing.remoteControlError}</p>
              </div>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={pairing.remoteControlPending}
              onClick={() => void setRemoteControl(true)}
            >
              {pairing.remoteControlPending ? <Loader2 className="animate-spin" /> : <RefreshCw className="size-3.5" />}
              Try again
            </Button>
          </div>
        )}

        <RegisteredSetting
          setting="devices.keepAwake"
          disabled={!isMac}
          description={isMac ? undefined : `Only while ${thisComputer} is plugged in. Available on macOS only.`}
          control={
            <Switch
              aria-label={`Keep ${thisComputer} awake while a phone is connected`}
              checked={isMac && keepAwake}
              disabled={!isMac || pairing.busy}
              onCheckedChange={(enabled) => void setKeepAwake(enabled)}
            />
          }
        />

        <RegisteredSetting
          setting="devices.guestsMayApprove"
          control={
            <Switch
              aria-label="Guests may approve permissions"
              checked={guestsMayApprovePermissions}
              disabled={pairing.busy}
              onCheckedChange={(enabled) => void setGuestsMayApprove(enabled)}
            />
          }
        />
      </div>

      <RegisteredSetting setting="devices.pairing"><section>
        <div className="text-sm font-medium">Pair a phone</div>
        <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
          {remoteControl
            ? `Scan a one-time code with TerminalX on your phone, then approve it here after comparing the fingerprint. The code is made on ${thisComputer} and never uploaded.`
            : "Turn on remote control first."}
        </p>
        <Button className="mt-3" size="sm" variant="secondary" disabled={!remoteControl} onClick={() => openPairPhone()}>
          <Smartphone /> Pair a phone…
        </Button>
      </section></RegisteredSetting>

      <RegisteredSetting setting="devices.paired"><section>
        <p className="text-xs leading-relaxed text-muted-foreground">
          Each device has its own revocable credential. Revoking one ends its live connection at once; Disconnect ends it and keeps the pairing.
        </p>
        <PairedDeviceList className="mt-3 rounded-lg border border-hairline" />
      </section></RegisteredSetting>

      {pairing.status.lastError && <p role="alert" className="text-xs text-destructive">{pairing.status.lastError}</p>}
    </div>
  );
}
