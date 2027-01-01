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
    <div>
      <RegisteredSetting setting="agents.readOnlyCommands"
        control={<Switch aria-label="Run harmless commands without asking" checked={enabled ?? false} disabled={enabled === null || saving} onCheckedChange={(next) => void change(next)} />}
      />
      {error && <p role="alert" className="px-4 pb-3 text-body text-destructive">{error}</p>}
    </div>
  );
}
