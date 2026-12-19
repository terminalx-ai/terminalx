// PRO-157, design 09.29: Settings → Advanced shows which Claude Code and Codex
// programs TerminalX runs. They are the same setting as each agent's
// Executable row in Settings → Agents.
import { useCallback } from "react";
import { Switch } from "@/components/ui/controls";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { refreshHarnesses } from "@/lib/sessions";
import { AgentExecutableRow } from "./AgentExecutable";
import { AdvancedTerminalSettings } from "./AdvancedTerminalSettings";
import { WorktreeFolderRow } from "./WorktreeFolderRow";
import { RegisteredSetting } from "./settingsRegistry";
import { SettingsCardGroup } from "./SettingsCard";

export function AdvancedTab() {
  const prefs = usePrefs();
  // A new program can change whether an agent is installed, for every picker.
  const changed = useCallback(() => { void refreshHarnesses().catch(() => {}); }, []);
  return <div className="flex flex-col gap-6" data-testid="advanced-settings">
    <SettingsCardGroup title="Workspaces & Executables">
      <RegisteredSetting setting="advanced.worktreeDir">
        <div>
          <WorktreeFolderRow inCard />
        </div>
      </RegisteredSetting>
      <RegisteredSetting setting="advanced.claudeExecutable">
        <div>
          <AgentExecutableRow inCard harness="claude" agentName="Claude Code" title="Claude Code executable" resetLabel="Use system Claude Code"
            description="Leave empty to use the one on your PATH. TerminalX checks it with --version." onChanged={changed} />
        </div>
      </RegisteredSetting>
      <RegisteredSetting setting="advanced.codexExecutable">
        <div>
          <AgentExecutableRow inCard harness="codex" agentName="Codex" title="Codex executable" resetLabel="Use system Codex"
            description="Leave empty to use the one on your PATH. TerminalX checks it with --version." onChanged={changed} />
        </div>
      </RegisteredSetting>
    </SettingsCardGroup>

    <SettingsCardGroup title="Terminal">
      <AdvancedTerminalSettings inCard />
    </SettingsCardGroup>

    <SettingsCardGroup title="Cloud Workspaces">
      <RegisteredSetting
        setting="advanced.syncFilesInNewCloudWorkspaces"
        control={
          <Switch
            checked={prefs.syncFilesInNewCloudWorkspaces}
            onCheckedChange={(checked) => setPrefs({ syncFilesInNewCloudWorkspaces: checked })}
          />
        }
      />
    </SettingsCardGroup>
  </div>;
}
