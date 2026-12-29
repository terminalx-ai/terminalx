import { Switch } from "@/components/ui/controls";
import { isMac } from "@/lib/platform";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { AdvancedTerminalSettings } from "./AdvancedTerminalSettings";
import { WorktreeFolderRow } from "./WorktreeFolderRow";
import { RegisteredSetting } from "./settingsRegistry";
import { SettingsCardGroup } from "./SettingsCard";

/** Settings → General → Terminal and folders. Which program an agent runs as is on that agent, in Agents and models. */
export function AdvancedTab() {
  const prefs = usePrefs();
  return <div className="flex flex-col gap-6" data-testid="advanced-settings">
    <SettingsCardGroup title="Terminals">
      <AdvancedTerminalSettings inCard />
      {isMac && <RegisteredSetting setting="general.optionAsMeta"
        control={<Switch aria-label="Option key works as Meta" checked={prefs.optionAsMeta} onCheckedChange={(optionAsMeta) => setPrefs({ optionAsMeta })} />}
      />}
    </SettingsCardGroup>
    <SettingsCardGroup title="Folders">
      <RegisteredSetting setting="advanced.worktreeDir"><div><WorktreeFolderRow inCard /></div></RegisteredSetting>
      <RegisteredSetting
        setting="advanced.syncFilesInNewCloudWorkspaces"
        control={<Switch aria-label="Copy cloud VMs to this computer" checked={prefs.syncFilesInNewCloudWorkspaces} onCheckedChange={(syncFilesInNewCloudWorkspaces) => setPrefs({ syncFilesInNewCloudWorkspaces })} />}
      />
    </SettingsCardGroup>
  </div>;
}
