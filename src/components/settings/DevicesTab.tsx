import { AlertCircle, RefreshCw, Smartphone } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { isMac, thisComputer } from "@/lib/platform";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { PairedDeviceList } from "@/components/pairing/PairedDevices";
import { useDataPrivacy } from "@/lib/dataPrivacy";
import { openPairPhone, setAutoApproveAccountDevices, setGuestsMayApprove, setKeepAwake, setRemoteControl, usePairing } from "@/lib/pairing";
import { PrivacyEmptyState } from "./DataPrivacySettings";
import { RegisteredSetting } from "./settingsRegistry";

export function DevicesTab() {
  return useDataPrivacy().enabled ? <PrivacyEmptyState /> : <DevicesTabContent />;
}

function DevicesTabContent() {
  const pairing = usePairing();

  if (!pairing.ready) {
    return (
      <div className="tx-late flex items-center gap-2 text-body text-muted-foreground">
        <ProcessingMark tone="current" decorative className="size-4" /> Loading devices…
      </div>
    );
  }

  const { remoteControl, keepAwake, guestsMayApprovePermissions, autoApproveAccountDevices } = pairing.status;

  return (
    <div className="flex flex-col gap-6">
      <section aria-label="Remote Control">
        <h3 className="mb-2 text-body font-medium text-foreground">Remote Control</h3>
        <div className="tx-quiet divide-y divide-hairline overflow-hidden rounded-xl">
          <div className="px-4 [&>[data-setting-id]>div]:border-b-0 [&>[data-setting-id]>div]:py-2">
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
                className="mb-3 flex items-start justify-between gap-3 rounded-lg bg-destructive/5 px-3 py-2.5 text-body"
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
                  {pairing.remoteControlPending ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw className="size-3.5" />}
                  Try again
                </Button>
              </div>
            )}
          </div>

          <div className="px-4 [&>[data-setting-id]>div]:border-b-0 [&>[data-setting-id]>div]:py-2">
            <RegisteredSetting
              setting="devices.autoApproveAccount"
              disabled={!remoteControl}
              description={!remoteControl ? "Requires remote control to be turned on." : undefined}
              control={
                <Switch
                  aria-label="Auto-connect devices on my account"
                  checked={remoteControl && autoApproveAccountDevices === true}
                  disabled={!remoteControl || pairing.remoteControlPending || pairing.busy || pairing.autoApprovePending}
                  onCheckedChange={(enabled) => void setAutoApproveAccountDevices(enabled)}
                />
              }
            />
          </div>

          <div className="px-4 [&>[data-setting-id]>div]:border-b-0 [&>[data-setting-id]>div]:py-2">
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
          </div>

          <div className="px-4 [&>[data-setting-id]>div]:border-b-0 [&>[data-setting-id]>div]:py-2">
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
        </div>
      </section>

      <RegisteredSetting setting="devices.pairing"><section aria-label="Pair a phone">
        <h3 className="mb-2 text-body font-medium text-foreground">Pair a phone</h3>
        <div className="tx-quiet flex flex-wrap items-center justify-between gap-4 overflow-hidden rounded-xl px-4 py-2">
          <div className="min-w-0 flex-1">
            <div className="text-body font-medium text-foreground">Connect a mobile device</div>
            <p className="mt-0.5 text-support leading-relaxed text-muted-foreground">
              {remoteControl
                ? `Scan a one-time code with TerminalX on your phone, then approve it here after comparing the fingerprint. The code is made on ${thisComputer} and never uploaded.`
                : "Turn on remote control first."}
            </p>
          </div>
          <Button className="shrink-0" size="sm" variant="outline" disabled={!remoteControl} onClick={() => openPairPhone()}>
            <Smartphone /> Pair a phone…
          </Button>
        </div>
      </section></RegisteredSetting>

      <RegisteredSetting setting="devices.paired"><section aria-label="Paired devices">
        <h3 className="mb-2 text-body font-medium text-foreground">Paired devices</h3>
        <p className="mb-2.5 text-support leading-relaxed text-muted-foreground">
          Each device has its own revocable credential. Revoking one ends its live connection at once; Disconnect ends it and keeps the pairing.
        </p>
        <PairedDeviceList />
      </section></RegisteredSetting>

      {pairing.status.lastError && <p role="alert" className="text-body text-destructive">{pairing.status.lastError}</p>}
    </div>
  );
}
