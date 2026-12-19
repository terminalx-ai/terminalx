import { useEffect, useState } from "react";
import { Plus, Trash2 } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { api, errorMessage, type FixedPortMapping, type PortForwardingSettings as PortForwardingConfig, type PortForwardingStrategy } from "@/lib/api";
import { thisComputer } from "@/lib/platform";
import { RegisteredSetting } from "./settingsRegistry";
import { SettingsCardGroup } from "./SettingsCard";

export const DEFAULT_PORT_FORWARDING: PortForwardingConfig = {
  strategy: "same",
  rangeFrom: 20000,
  rangeTo: 29999,
  oneWorkspaceAtATime: true,
  fixedMappings: [],
};

export function parsePortNumber(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{1,5}$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

export function validatePortRange(fromRaw: string, toRaw: string): string | null {
  const from = parsePortNumber(fromRaw);
  const to = parsePortNumber(toRaw);
  if (from === null || to === null) return "Enter a port from 1 to 65535.";
  if (from > to) return "Start port must be less than or equal to end port.";
  return null;
}

export interface FixedMappingErrors {
  remote?: string;
  local?: string;
}

export function validateFixedMappingDraft(
  remoteRaw: string,
  localRaw: string,
  existing: readonly FixedPortMapping[],
  localInUse = false,
): FixedMappingErrors {
  const errors: FixedMappingErrors = {};
  const remote = parsePortNumber(remoteRaw);
  const local = parsePortNumber(localRaw);
  if (remote === null) {
    errors.remote = "Enter a port from 1 to 65535.";
  } else if (existing.some((entry) => entry.remotePort === remote)) {
    errors.remote = `Remote port ${remote} is already mapped.`;
  }
  if (local === null) {
    errors.local = "Enter a port from 1 to 65535.";
  } else if (existing.some((entry) => entry.localPort === local)) {
    errors.local = `Local port ${local} is already mapped.`;
  } else if (localInUse) {
    errors.local = `Port ${local} is already in use on ${thisComputer}.`;
  }
  return errors;
}

export function PortForwardingSettings({ revision }: { revision?: number }) {
  const [config, setConfig] = useState<PortForwardingConfig>(DEFAULT_PORT_FORWARDING);
  const [rangeFrom, setRangeFrom] = useState(String(DEFAULT_PORT_FORWARDING.rangeFrom));
  const [rangeTo, setRangeTo] = useState(String(DEFAULT_PORT_FORWARDING.rangeTo));
  const [rangeError, setRangeError] = useState<string | null>(null);

  const [newRemote, setNewRemote] = useState("");
  const [newLocal, setNewLocal] = useState("");
  const [newNote, setNewNote] = useState("");
  const [mappingErrors, setMappingErrors] = useState<FixedMappingErrors>({});
  const [checkingPort, setCheckingPort] = useState(false);

  const [busy, setBusy] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void Promise.resolve()
      .then(() => api.portForwardingSettingsGet())
      .then((loaded) => {
        if (!live || !loaded || typeof loaded !== "object") return;
        setConfig(loaded);
        setRangeFrom(String(loaded.rangeFrom));
        setRangeTo(String(loaded.rangeTo));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [revision]);

  const persist = async (next: PortForwardingConfig): Promise<boolean> => {
    setBusy(true);
    setSaveError(null);
    try {
      const saved = await api.portForwardingSettingsSet(next);
      const resolved = saved && typeof saved === "object" ? saved : next;
      setConfig(resolved);
      setRangeFrom(String(resolved.rangeFrom));
      setRangeTo(String(resolved.rangeTo));
      return true;
    } catch (failure) {
      setSaveError(errorMessage(failure));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const commitRange = async (fromText: string, toText: string) => {
    const error = validatePortRange(fromText, toText);
    setRangeError(error);
    if (error) return;
    const nextFrom = parsePortNumber(fromText)!;
    const nextTo = parsePortNumber(toText)!;
    if (nextFrom === config.rangeFrom && nextTo === config.rangeTo) return;
    await persist({ ...config, rangeFrom: nextFrom, rangeTo: nextTo });
  };

  const addMapping = async () => {
    const basicErrors = validateFixedMappingDraft(newRemote, newLocal, config.fixedMappings, false);
    if (basicErrors.remote || basicErrors.local) {
      setMappingErrors(basicErrors);
      return;
    }
    const remotePort = parsePortNumber(newRemote)!;
    const localPort = parsePortNumber(newLocal)!;
    setCheckingPort(true);
    let inUse = false;
    try {
      inUse = (await api.portForwardingCheckLocalPort(localPort)) === true;
    } catch {
      inUse = false;
    } finally {
      setCheckingPort(false);
    }
    if (inUse) {
      setMappingErrors(validateFixedMappingDraft(newRemote, newLocal, config.fixedMappings, true));
      return;
    }
    const nextEntry: FixedPortMapping = {
      remotePort,
      localPort,
      ...(newNote.trim() ? { note: newNote.trim() } : {}),
    };
    const ok = await persist({
      ...config,
      fixedMappings: [...config.fixedMappings, nextEntry],
    });
    if (ok) {
      setNewRemote("");
      setNewLocal("");
      setNewNote("");
      setMappingErrors({});
    }
  };

  const removeMapping = async (remotePort: number) => {
    await persist({
      ...config,
      fixedMappings: config.fixedMappings.filter((entry) => entry.remotePort !== remotePort),
    });
  };

  return (
    <div className="flex flex-col gap-2" data-testid="port-forwarding-settings">
      <SettingsCardGroup title="Port forwarding">
      <RegisteredSetting
        setting="integrations.portForwardingOneAtATime"
        control={
          <Switch
            aria-label="One workspace at a time"
            checked={config.oneWorkspaceAtATime}
            disabled={busy}
            onCheckedChange={(oneWorkspaceAtATime) => void persist({ ...config, oneWorkspaceAtATime })}
          />
        }
      />

      <RegisteredSetting
        setting="integrations.portForwardingStrategy"
        control={
          <Segmented<PortForwardingStrategy>
            aria-label="Local port strategy"
            value={config.strategy}
            disabled={busy}
            onChange={(strategy) => void persist({ ...config, strategy })}
            options={[
              { value: "same", label: "Same port as remote" },
              { value: "range", label: "Port from a range" },
            ]}
          />
        }
      />

      <RegisteredSetting
        setting="integrations.portForwardingRange"
        control={
          <div className="flex flex-col items-end gap-1">
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                inputMode="numeric"
                aria-label="Local port range start"
                value={rangeFrom}
                disabled={busy}
                onChange={(event) => {
                  const value = event.target.value.trim();
                  setRangeFrom(value);
                  setRangeError(validatePortRange(value, rangeTo));
                }}
                onBlur={() => void commitRange(rangeFrom, rangeTo)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void commitRange(rangeFrom, rangeTo);
                }}
                className="h-7 w-20 rounded-md border border-hairline bg-well px-2 text-right font-mono text-xs outline-none focus-visible:border-ring"
              />
              <span className="text-xs text-faint">–</span>
              <input
                type="text"
                inputMode="numeric"
                aria-label="Local port range end"
                value={rangeTo}
                disabled={busy}
                onChange={(event) => {
                  const value = event.target.value.trim();
                  setRangeTo(value);
                  setRangeError(validatePortRange(rangeFrom, value));
                }}
                onBlur={() => void commitRange(rangeFrom, rangeTo)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void commitRange(rangeFrom, rangeTo);
                }}
                className="h-7 w-20 rounded-md border border-hairline bg-well px-2 text-right font-mono text-xs outline-none focus-visible:border-ring"
              />
            </div>
            {rangeError && (
              <span role="alert" className="text-2xs text-destructive">
                {rangeError}
              </span>
            )}
          </div>
        }
      />

      <RegisteredSetting setting="integrations.portForwardingFixedMappings">
        <div className="px-4 py-3.5" data-testid="fixed-mappings-section">
          <div className="text-sm font-medium text-foreground">Fixed mappings</div>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            Pin a workspace port to a specific local port on {thisComputer} every time it is forwarded.
          </p>

          {config.fixedMappings.length > 0 && (
            <div className="mt-2.5 overflow-hidden rounded-lg border border-hairline">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-hairline bg-well/60 text-2xs uppercase tracking-wide text-faint">
                  <tr>
                    <th className="px-2.5 py-1.5 font-medium">Remote</th>
                    <th className="px-2.5 py-1.5 font-medium">Local</th>
                    <th className="px-2.5 py-1.5 font-medium">Note</th>
                    <th className="w-10 px-2 py-1.5" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-hairline">
                  {config.fixedMappings.map((mapping) => (
                    <tr key={`${mapping.remotePort}-${mapping.localPort}`} data-testid={`fixed-mapping-${mapping.remotePort}`}>
                      <td className="px-2.5 py-1.5 font-mono text-foreground">{mapping.remotePort}</td>
                      <td className="px-2.5 py-1.5 font-mono text-add">→ {mapping.localPort}</td>
                      <td className="px-2.5 py-1.5 text-muted-foreground">{mapping.note ?? ""}</td>
                      <td className="px-2 py-1.5 text-right">
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          aria-label={`Remove mapping for remote port ${mapping.remotePort}`}
                          disabled={busy}
                          onClick={() => void removeMapping(mapping.remotePort)}
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <form
            className="mt-2.5 flex flex-wrap items-start gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void addMapping();
            }}
          >
            <div className="flex flex-col gap-1">
              <input
                type="text"
                inputMode="numeric"
                aria-label="Remote port"
                placeholder="Remote (e.g. 5432)"
                value={newRemote}
                disabled={busy || checkingPort}
                onChange={(event) => {
                  setNewRemote(event.target.value.trim());
                  if (mappingErrors.remote) setMappingErrors((prev) => ({ ...prev, remote: undefined }));
                }}
                className="h-8 w-32 rounded-md border border-hairline bg-well px-2 font-mono text-xs outline-none placeholder:font-sans placeholder:text-faint focus-visible:border-ring"
              />
              {mappingErrors.remote && (
                <span role="alert" className="text-2xs text-destructive">
                  {mappingErrors.remote}
                </span>
              )}
            </div>
            <span className="mt-2 text-xs text-faint" aria-hidden>→</span>
            <div className="flex flex-col gap-1">
              <input
                type="text"
                inputMode="numeric"
                aria-label="Local port"
                placeholder="Local (e.g. 15432)"
                value={newLocal}
                disabled={busy || checkingPort}
                onChange={(event) => {
                  setNewLocal(event.target.value.trim());
                  if (mappingErrors.local) setMappingErrors((prev) => ({ ...prev, local: undefined }));
                }}
                className="h-8 w-32 rounded-md border border-hairline bg-well px-2 font-mono text-xs outline-none placeholder:font-sans placeholder:text-faint focus-visible:border-ring"
              />
              {mappingErrors.local && (
                <span role="alert" className="text-2xs text-destructive">
                  {mappingErrors.local}
                </span>
              )}
            </div>
            <input
              type="text"
              aria-label="Mapping note"
              placeholder="Note (optional)"
              value={newNote}
              maxLength={120}
              disabled={busy || checkingPort}
              onChange={(event) => setNewNote(event.target.value)}
              className="h-8 min-w-36 flex-1 rounded-md border border-hairline bg-well px-2 text-xs outline-none placeholder:text-faint focus-visible:border-ring"
            />
            <Button size="sm" variant="outline" type="submit" disabled={busy || checkingPort || !newRemote || !newLocal}>
              {checkingPort ? <ProcessingMark tone="current" decorative className="size-3.5" /> : <Plus className="size-3.5" />}
              Add mapping
            </Button>
          </form>
        </div>
      </RegisteredSetting>
      </SettingsCardGroup>

      {saveError && (
        <p role="alert" className="mt-1 text-xs text-destructive">
          {saveError}
        </p>
      )}
    </div>
  );
}
