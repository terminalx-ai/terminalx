import { useEffect, useState } from "react";
import {
  AlertCircle,
  PictureInPicture2,
  Power,
  RefreshCw,
  Smartphone,
} from "@/icons";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import {
  bootAndOpenSimulator,
  openFloatingSimulator,
  refreshSimulators,
  setPanelSimulatorTarget,
  shutdownSimulator,
  useSimulator,
  type SimulatorDevice,
} from "@/lib/simulator";
import { SimulatorScreen } from "./SimulatorScreen";
import { WithTooltip } from "@/components/ui/tooltip";

/**
 * Right-Panel Simulator tab: lists available & running iOS Simulators and Android
 * Emulators/devices, lets users launch into the bottom-right floating viewport (or Duo),
 * or interact directly docked inside the Right Panel.
 */
export function SimulatorPanel({ active }: { active: boolean }) {
  const { devices, status, loading, error, panelTarget, floating } = useSimulator();
  const [bootingKey, setBootingKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    void refreshSimulators();
  }, [active]);

  const iosDevices = devices.filter((d) => d.platform === "ios");
  const androidDevices = devices.filter((d) => d.platform === "android");

  const handleLaunch = async (
    device: SimulatorDevice,
    presentation: "floating" | "panel",
    slot: "primary" | "secondary" = "primary",
  ) => {
    const key = `${device.platform}:${device.id}`;
    setBootingKey(key);
    setActionError(null);
    try {
      await bootAndOpenSimulator(device, { presentation, slot });
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBootingKey(null);
    }
  };

  const handleShutdown = async (device: SimulatorDevice) => {
    setActionError(null);
    try {
      await shutdownSimulator(device.platform, device.id);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  if (panelTarget) {
    return (
      <div className="flex h-full min-h-0 flex-col bg-background" data-testid="simulator-panel-active">
        <div className="flex shrink-0 items-center gap-2 border-b border-hairline px-3 py-2 text-xs">
          <Smartphone className="size-3.5 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-medium text-foreground">{panelTarget.name}</span>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              openFloatingSimulator(panelTarget, "primary");
              setPanelSimulatorTarget(null);
            }}
          >
            <PictureInPicture2 className="size-3" />
            Float
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setPanelSimulatorTarget(null)}>
            Devices
          </Button>
        </div>
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden p-3">
          <div className="flex h-full max-h-[760px] w-full max-w-[380px] items-center justify-center">
            <SimulatorScreen
              target={panelTarget}
              variant="panel"
              className="h-full w-full"
              onFloat={() => {
                openFloatingSimulator(panelTarget, "primary");
                setPanelSimulatorTarget(null);
              }}
              onClose={() => setPanelSimulatorTarget(null)}
              onPowerOff={() => void shutdownSimulator(panelTarget.platform, panelTarget.deviceId)}
            />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="simulator-panel">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-hairline px-3 py-2">
        <h2 className="text-sm font-medium text-foreground">Simulators</h2>
        <WithTooltip label="Refresh simulators"><Button
          size="icon-xs"
          variant="ghost"
          busy={loading}
          onClick={() => void refreshSimulators()}
          aria-label="Refresh simulators"
        >
          <RefreshCw />
        </Button></WithTooltip>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3 scrollbar-thin">
        {(error || actionError) && (
          <div
            role="alert"
            className="flex items-start gap-2 text-xs text-destructive"
          >
            <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 break-words">{actionError ?? error}</span>
          </div>
        )}

        <PlatformSection
          title="iPhone and iPad"
          available={status?.ios.available ?? true}
          reason={status?.ios.reason}
          empty="No simulators yet. Add one in Xcode, under Window, Devices and Simulators."
          devices={iosDevices}
          bootingKey={bootingKey}
          canDuo={Boolean(floating.open && floating.primary)}
          onLaunch={handleLaunch}
          onShutdown={handleShutdown}
        />

        <PlatformSection
          title="Android"
          available={status?.android.available ?? true}
          reason={status?.android.reason}
          empty="No emulators yet. Create one in Android Studio’s Device Manager, or connect a phone with USB debugging on."
          devices={androidDevices}
          bootingKey={bootingKey}
          canDuo={Boolean(floating.open && floating.primary)}
          onLaunch={handleLaunch}
          onShutdown={handleShutdown}
        />
      </div>
    </div>
  );
}

function PlatformSection({
  title,
  available,
  reason,
  empty,
  devices,
  bootingKey,
  canDuo,
  onLaunch,
  onShutdown,
}: {
  title: string;
  available: boolean;
  reason?: string;
  /** What to do when there is no device yet. */
  empty: string;
  devices: SimulatorDevice[];
  bootingKey: string | null;
  canDuo: boolean;
  onLaunch: (device: SimulatorDevice, presentation: "floating" | "panel", slot?: "primary" | "secondary") => void;
  onShutdown: (device: SimulatorDevice) => void;
}) {
  return (
    <section className="space-y-1.5">
      <div className="flex items-center justify-between px-1">
        <h3 className="text-sm font-medium text-foreground">{title}</h3>
      </div>

      {!available && reason && (
        <p className="px-1 text-xs text-muted-foreground">
          {reason}
        </p>
      )}

      {available && devices.length === 0 && (
        <p className="px-1 text-xs text-muted-foreground">
          {empty}
        </p>
      )}

      <div>
        {devices.map((device) => {
          const key = `${device.platform}:${device.id}`;
          const isBooting = bootingKey === key;
          return (
            <div
              key={key}
              data-testid={`simulator-row-${device.id}`}
              className="flex items-center gap-2 -mx-1 rounded-lg px-2 py-2 text-xs hover:bg-veil"
            >
              <span
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  device.booted ? "bg-success" : "bg-faint",
                )}
                title={device.booted ? "Running" : "Off"}
              />
              <div className="min-w-0 flex-1">
                <div className="truncate font-medium text-foreground">{device.name}</div>
                <div className="truncate text-xs text-muted-foreground">
                  {device.osVersion}
                  {device.booted ? " · Running" : ""}
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  size="xs"
                  variant="secondary"
                  busy={isBooting}
                  disabled={Boolean(bootingKey)}
                  onClick={() => onLaunch(device, "floating", "primary")}
                  title="Open floating over the app"
                >
                  {device.booted ? "Open" : "Start"}
                </Button>
                {canDuo && (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={Boolean(bootingKey)}
                    onClick={() => onLaunch(device, "floating", "secondary")}
                    title="Open next to the one that floats now"
                  >
                    Beside it
                  </Button>
                )}
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={Boolean(bootingKey)}
                  onClick={() => onLaunch(device, "panel", "primary")}
                  title="Open in this panel"
                >
                  In panel
                </Button>
                {device.booted && !device.physical && (
                  <WithTooltip label="Power off simulator">
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      disabled={Boolean(bootingKey)}
                      onClick={() => onShutdown(device)}
                      aria-label={`Power off ${device.name}`}
                    >
                      <Power className="size-3" />
                    </Button>
                  </WithTooltip>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
