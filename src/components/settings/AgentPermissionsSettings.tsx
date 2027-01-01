import { useEffect, useState, useSyncExternalStore } from "react";
import { Switch } from "@/components/ui/controls";
import { TeamArtifactsPublishSetting } from "@/components/teamArtifacts/PublishSetting";
import { useAccount } from "@/lib/account";
import { CLOUD_CONTROL_HAS_SETTING, CLOUD_CONTROL_POLICY, CLOUD_CONTROL_SETTING, cloudControlEnabled, loadCloudControlSetting, requestCloudControlSetting, subscribeCloudControlSetting } from "@/lib/cloudControl";
import { teamArtifactOrg } from "@/lib/teamArtifacts";
import { CommandApprovalSettings } from "./CommandApprovalSettings";
import { ComputerUseRows } from "./ComputerUseSettings";
import { SettingsCardGroup } from "./SettingsCard";
import { FullDiskAccessRow } from "./SystemPowerSettings";
import { RegisteredSetting } from "./settingsRegistry";

/** What agents may do without asking, and beyond their project: each permission, wherever it is kept, in one list. */
export function AgentPermissionsSettings() {
  const account = useAccount().status;
  return (
    <SettingsCardGroup title="What agents may do" note="On this computer, in every project.">
      <CommandApprovalSettings />
      {CLOUD_CONTROL_HAS_SETTING && <CloudControlRow />}
      {/* PRO-158: shown once an organization has team artifacts. */}
      {teamArtifactOrg(account) && <TeamArtifactsPublishSetting />}
      <ComputerUseRows />
      <FullDiskAccessRow />
    </SettingsCardGroup>
  );
}

/** PRO-40: the switch lives in native code (the control socket reads it itself); this shows what it says. */
function CloudControlRow() {
  const on = useSyncExternalStore(subscribeCloudControlSetting, cloudControlEnabled, cloudControlEnabled);
  const [reason, setReason] = useState<string | null>(null);
  useEffect(() => { void loadCloudControlSetting(); }, []);
  return (
    <>
      <RegisteredSetting setting="general.cloudControl"
        label={CLOUD_CONTROL_SETTING}
        description={<>Agents on this computer can list, read, message, start and create cloud VMs, within your permissions. That can cost money without asking you again. {CLOUD_CONTROL_POLICY === "both" ? "Stopping one still asks each time." : "They can stop one too."}</>}
        control={
          <Switch
            aria-label={CLOUD_CONTROL_SETTING}
            checked={on}
            onCheckedChange={(next) => {
              setReason(null);
              void requestCloudControlSetting(next).then((result) => setReason(result.reason));
            }}
          />
        }
      />
      {/* Why the switch did not turn on (refused, not answered, or asked again too soon): never a silent no. */}
      {reason && <p role="status" data-testid="cloud-control-reason" className="px-4 py-2.5 text-body text-warning">{reason}</p>}
    </>
  );
}
