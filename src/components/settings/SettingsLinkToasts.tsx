import { AlertCircle, CheckCircle2, Link } from "@/icons";
import { Button } from "@/components/ui/button";
import { CornerNotice } from "@/components/ui/CornerNotice";
import { openSettingRow } from "@/lib/settingsLinks";
import { dismissSettingToast, useSettingToasts, type SettingToast } from "@/lib/settingsToasts";
import type { SettingId } from "./settingsRegistry";

/** Setting-link toasts (PRO-127, design 09.33): a link copied, a setting turned on by a link, or one a link can't turn on. */
export function SettingsLinkToasts() {
  return useSettingToasts().map((toast) => <SettingLinkToast key={toast.id} toast={toast} />);
}

/** One line: what happened and, for a setting a link turned on, the way to it. Each goes by itself (SETTING_TOAST_MS). */
function SettingLinkToast({ toast }: { toast: SettingToast }) {
  const open = () => {
    dismissSettingToast(toast.id);
    openSettingRow(toast.settingId as SettingId);
  };
  return (
    <CornerNotice
      label={toast.message}
      compact
      icon={toast.kind === "copied" ? Link : toast.kind === "enabled" ? CheckCircle2 : AlertCircle}
      tone={toast.kind === "enabled" ? "done" : toast.kind === "copied" ? "neutral" : "attention"}
      title={toast.message}
      actions={toast.kind === "enabled" && <Button size="xs" variant="secondary" onClick={open}>Open setting</Button>}
    />
  );
}
