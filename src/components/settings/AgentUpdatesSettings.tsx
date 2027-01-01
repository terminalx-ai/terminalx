import { useEffect } from "react";
import { RefreshCw } from "@/icons";
import { AgentUpdateRows, UpdateAllAgents, agentUpdateItems } from "@/components/layout/AgentUpdates";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { cn } from "@/lib/cn";
import { checkAgentUpdates, listAgentUpdates, useAgentUpdates, type AgentRelease } from "@/lib/agentUpdates";
import { PRIVACY_MESSAGE, useDataPrivacy } from "@/lib/dataPrivacy";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { SETTINGS_CARD_CONTAINER_CLASS, SETTINGS_CARD_TITLE_CLASS } from "./SettingsCard";
import { RegisteredSetting } from "./settingsRegistry";

const list = new Intl.ListFormat("en", { type: "conjunction" });

function checkedText(at: number | null): string | null {
  return at === null ? null : `Checked at ${new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

/** What is left to say under the updates: who is current, and who has a release only the reader can install. */
function restText(releases: readonly AgentRelease[]): string | null {
  const current = releases.filter((release) => !release.behind).map((release) => release.name);
  const byHand = releases.filter((release) => release.behind && !release.offer).map((release) => `${release.name} ${release.latest}`);
  const parts = [
    current.length > 0 && `${list.format(current)} ${current.length === 1 ? "is" : "are"} up to date.`,
    byHand.length > 0 && `${list.format(byHand)} ${byHand.length === 1 ? "is" : "are"} available. Update ${byHand.length === 1 ? "it" : "them"} the way you installed ${byHand.length === 1 ? "it" : "them"}.`,
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : null;
}

/** Settings → Agents: the new releases of the installed agents, and whether to be told of them. */
export function AgentUpdatesSettings() {
  const snapshot = useAgentUpdates();
  const prefs = usePrefs();
  const privacy = useDataPrivacy().enabled;
  useEffect(() => { void checkAgentUpdates(); return listAgentUpdates(); }, []);
  const items = agentUpdateItems(snapshot);
  const rest = privacy ? `${PRIVACY_MESSAGE}.` : restText(snapshot.releases) ?? (snapshot.checking || snapshot.checkedAt === null ? "Looking for new releases…" : "No release information for the installed agents. Check the internet connection, then try again.");
  return (
    <section aria-label="Agent updates">
      <div className="mb-1 flex items-center gap-2">
        <h3 className={cn(SETTINGS_CARD_TITLE_CLASS, "mb-0")}>Updates</h3>
        <span className="ml-auto text-support text-faint">{checkedText(snapshot.checkedAt)}</span>
        <Button size="xs" variant="ghost" className="text-body" disabled={snapshot.checking || privacy} onClick={() => void checkAgentUpdates({ fresh: true })}>
          {snapshot.checking ? <ProcessingMark size="icon" tone="current" decorative /> : <RefreshCw />} Check now
        </Button>
      </div>
      <div className={SETTINGS_CARD_CONTAINER_CLASS}>
        <RegisteredSetting setting="agents.updates"><div>
          <AgentUpdateRows items={items} rowClassName="px-4" />
          <div className={cn("flex min-h-10 flex-wrap items-center gap-2 px-4 py-2 text-support leading-relaxed text-muted-foreground", items.length > 0 && "border-t border-hairline")}>
            <span role="status" className="min-w-0 flex-1">{rest}</span>
            <UpdateAllAgents items={items} size="xs" />
          </div>
        </div></RegisteredSetting>
        <RegisteredSetting setting="agents.updateNotices" control={<Switch checked={prefs.agentUpdateNotices} onCheckedChange={(agentUpdateNotices) => setPrefs({ agentUpdateNotices })} />} />
      </div>
    </section>
  );
}
