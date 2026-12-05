import { useSettingsFile } from "@/lib/settingsFile";
import { RegisteredSetting } from "./settingsRegistry";
import { useEffect, useState } from "react";
import { Switch } from "@/components/ui/controls";
import { agentSettings, errorMessage } from "@/lib/api";

export function CommandApprovalSettings() {
  const { revision } = useSettingsFile();
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    Promise.resolve().then(() => agentSettings.get())
      .then((settings) => live && setEnabled(settings.readOnlyCommands))
      .catch((e) => live && setError(errorMessage(e)));
    return () => { live = false; };
  }, [revision]);

  const change = async (next: boolean) => {
    setSaving(true);
    setError(null);
    try {
      setEnabled((await agentSettings.setReadOnlyCommands(next)).readOnlyCommands);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="overflow-hidden rounded-xl border border-hairline bg-veil-card/40 px-4 [&_[data-setting-id]>div]:border-b-0 [&_[data-setting-id]>div]:py-3.5">
      <RegisteredSetting setting="agents.readOnlyCommands"
        control={<Switch aria-label="Allow read-only commands in Ask mode" checked={enabled ?? false} disabled={enabled === null || saving} onCheckedChange={(next) => void change(next)} />}
      />
      {error && <p role="alert" className="pb-3 text-xs text-destructive">{error}</p>}
    </div>
  );
}
