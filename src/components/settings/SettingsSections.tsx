import { openSupportReport } from "@/components/SupportReportDialog";
import { SettingsDescription } from "./SettingsDescription";
import { SettingsFileRow } from "./SettingsFile";
import { useSettingsFile } from "@/lib/settingsFile";
import { saveSidebarOrder, useSidebarOrder } from "@/lib/sidebarOrder";
import { SidebarOrderError } from "@/components/layout/SidebarSort";
import { RegisteredSetting } from "./settingsRegistry";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Check, ChevronsUpDown, ExternalLink, Loader2, Monitor, Moon, RefreshCw, Sun } from "@/icons";
import { bindingText, useKeymap } from "@/lib/shortcuts";
import { isMac, profile } from "@/lib/platform";
import { getVersion } from "@tauri-apps/api/app";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { LocalGitHubConnection, LocalGitLabConnection } from "@/components/changes/GitRecovery";
import { AgentsPanel } from "./AgentsPanel";
import { Markdown } from "@/components/chat/Markdown";
import { cn } from "@/lib/cn";
import { THEMES, hasLightMode, setMode, setTheme, useTheme, type Mode, type ThemeId } from "@/lib/theme";
import { CLOUD_CONTROL_HAS_SETTING, CLOUD_CONTROL_POLICY, CLOUD_CONTROL_SETTING, cloudControlEnabled, loadCloudControlSetting, requestCloudControlSetting, subscribeCloudControlSetting } from "@/lib/cloudControl";
import { setPrefs, usePrefs } from "@/lib/prefs";
import { repoFile } from "@/lib/repo";
import { refreshHarnesses, useSessionStore } from "@/lib/sessions";
import { api, errorMessage, gh, USAGE_REFRESH_MINUTES, type AccountGithubIdentity, type BrowserRuntimeStatus, type CliToolStatus, type SkillInstallStatus } from "@/lib/api";
import { GitHubSignInSheet } from "./GitHubSignInSheet";
import { LinearAccountRow } from "./LinearManageDialog";
import { JiraAccountRow } from "./JiraAccountRow";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { PortForwardingSettings } from "./PortForwardingSettings";
import { ComputerUseRows } from "./ComputerUseSettings";
import changelog from "../../../CHANGELOG.md?raw";
import { setStatusSettings, useStatus } from "@/lib/status";
import { useAccount } from "@/lib/account";
import { AgentIdleSettings } from "./AgentIdleSettings";
import { CommandApprovalSettings } from "./CommandApprovalSettings";
import { ArchiveIdleSettings } from "./ArchiveIdleSettings";
import { LocalRuntimeSettings } from "./LocalRuntimeSettings";
import { LayeredConfiguration } from "./LayeredConfiguration";
import { openStartupDiagnostics } from "@/lib/startupDiagnostics";
import { QuickChatSettings } from "./FloatingWindowSettings";
import { CopyAgentConfigsRow } from "./AgentConfigsDialog";
import { SnippetManager } from "./SnippetManager";
import { AppearanceAccentRow } from "./AppearanceAccentRow";
import { AppearanceAccessibilityRows } from "./AppearanceAccessibilityRows";
import { AppearanceTypographyRows } from "./AppearanceTypographyRows";
import { AppearanceCodeMarkdownRows } from "./AppearanceCodeMarkdownRows";
import { GeneralBehaviorRows, GeneralLowerBehaviorRows } from "./GeneralBehaviorSettings";
import { AboutHelpSection, AboutUpdatesSection } from "./AboutUpdateSection";
import { LocalDiagnosticsPage } from "./LocalDiagnosticsPage";
import { SystemPowerRows } from "./SystemPowerSettings";
import { TeamArtifactsPublishSetting } from "@/components/teamArtifacts/PublishSetting";
import { teamArtifactOrg } from "@/lib/teamArtifacts";

export function GeneralTab() {
  const prefs = usePrefs();
  // PRO-377: the layout, sidebar and status bar rows live here; Appearance keeps the design's rows (09.08).
  const order = useSidebarOrder();
  const status = useStatus();
  const account = useAccount().status;
  // PRO-40: the switch lives in native code (the control socket reads it itself); this shows what it says.
  const cloudControlOn = useSyncExternalStore(subscribeCloudControlSetting, cloudControlEnabled, cloudControlEnabled);
  const [cloudControlReason, setCloudControlReason] = useState<string | null>(null);
  useEffect(() => {
    void loadCloudControlSetting();
  }, []);
  const [cli, setCli] = useState<CliToolStatus | null>(null);
  const [cliBusy, setCliBusy] = useState(false);
  const [cliError, setCliError] = useState<string | null>(null);
  useEffect(() => {
    api.cliToolStatus().then(setCli).catch((error) => setCliError(errorMessage(error)));
  }, []);
  const installCli = async () => {
    setCliBusy(true);
    setCliError(null);
    try {
      setCli(await api.installCliTool());
    } catch (error) {
      setCliError(errorMessage(error));
    } finally {
      setCliBusy(false);
    }
  };
  return (
    <div className="flex flex-col">
      <SettingsFileRow />
      <RegisteredSetting setting="general.websiteLinks" control={<Segmented aria-label="Website links" value={prefs.linkBrowser} onChange={(v) => setPrefs({ linkBrowser: v, linkBrowserChosen: true })} options={[{ value: "ask", label: "Ask every time" }, { value: "system", label: "System Browser" }, { value: "terminalx", label: "TerminalX Browser" }]} />} />
      <RegisteredSetting setting="general.linkActions" control={<Switch checked={prefs.linkActions} onCheckedChange={(v) => setPrefs({ linkActions: v })} />} />
      {/* PRO-40: unless the app ships the in-window confirmation alone. */}
      {CLOUD_CONTROL_HAS_SETTING && (
        <RegisteredSetting setting="general.cloudControl"
          label={CLOUD_CONTROL_SETTING}
          description={`Off: the terminalx command line cannot see or change cloud workspaces. On: agents in local sessions can list workspaces, read conversations, send messages, launch sessions, and resume or create workspaces within your permissions. This authorizes billed compute without another confirmation. ${CLOUD_CONTROL_POLICY === "both" ? "Stopping a workspace still asks you each time." : "Stopping is also allowed."}`}
          control={
            <Switch
              aria-label={CLOUD_CONTROL_SETTING}
              checked={cloudControlOn}
              onCheckedChange={(v) => {
                setCloudControlReason(null);
                void requestCloudControlSetting(v).then((result) => setCloudControlReason(result.reason));
              }}
            />
          }
        />
      )}
      {/* Why the switch did not turn on (refused, not answered, or asked again too soon): never a silent no. */}
      {CLOUD_CONTROL_HAS_SETTING && cloudControlReason && (
        <p role="status" data-testid="cloud-control-reason" className="pb-2 text-2xs text-warning">
          {cloudControlReason}
        </p>
      )}
      {/* PRO-158: shown once an organization has team artifacts. */}
      {teamArtifactOrg(account) && <TeamArtifactsPublishSetting />}
      <RegisteredSetting setting="general.commandLine"
        description={
          cli?.installed
            ? `terminalx and tnx are installed in ${cli.directory}.`
            : "Install terminalx and its tnx alias in ~/.local/bin so shells and agents can control this app."
        }
        control={
          <Button size="sm" variant="outline" disabled={cliBusy || cli?.installed} onClick={() => void installCli()}>
            {cliBusy ? <Loader2 className="animate-spin" /> : cli?.installed ? <Check /> : null}
            {cli?.installed ? "Installed" : "Install"}
          </Button>
        }
      />
      {cliError && <div className="-mt-2 mb-3 text-xs text-destructive">{cliError}</div>}
      <LayeredConfiguration />
      <ComputerUseRows />
      <SystemPowerRows />
      <BrowserRuntimeRow />
      <GeneralBehaviorRows />
      <RegisteredSetting setting="general.mentionNotifications"
        control={<Switch checked={prefs.mentionNotifications} onCheckedChange={(v) => setPrefs({ mentionNotifications: v })} />}
      />
      <RegisteredSetting setting="general.animations"
        control={<Switch checked={prefs.animations} onCheckedChange={(v) => setPrefs({ animations: v })} />}
      />
      <GeneralLowerBehaviorRows />
      <RegisteredSetting setting="general.foldToolCalls"
        control={<Switch checked={prefs.foldToolCalls} onCheckedChange={(v) => setPrefs({ foldToolCalls: v })} />}
      />
      <RegisteredSetting setting="general.turnChanges"
        control={<Switch aria-label="Show files changed" checked={prefs.turnChanges} onCheckedChange={(v) => setPrefs({ turnChanges: v })} />}
      />
      <RegisteredSetting setting="general.secondOpinionButton"
        control={<Switch aria-label="Second opinion button" checked={prefs.secondOpinionButton} onCheckedChange={(v) => setPrefs({ secondOpinionButton: v })} />}
      />
      <RegisteredSetting setting="general.promptMap"
        control={<Switch aria-label="Prompt map" checked={prefs.promptMap} onCheckedChange={(v) => setPrefs({ promptMap: v })} />}
      />
      <RegisteredSetting setting="general.textSize"
        control={
          <Segmented
            aria-label="Text size"
            value={prefs.fontScale}
            onChange={(v) => setPrefs({ fontScale: v })}
            options={[
              { value: "sm", label: "Small" },
              { value: "md", label: "Default" },
              { value: "lg", label: "Large" },
            ]}
          />
        }
      />
      <RegisteredSetting setting="general.transcriptLayout"
        control={
          <Segmented
            aria-label="Transcript layout"
            value={prefs.transcriptLayout}
            onChange={(v) => setPrefs({ transcriptLayout: v })}
            options={[
              { value: "wide", label: "Wide" },
              { value: "chat", label: "Chat" },
            ]}
          />
        }
      />
      <RegisteredSetting setting="general.customOrder"
        control={<Switch aria-label="Custom order" checked={order.custom} disabled={!order.loaded || order.pending} onCheckedChange={(custom) => void saveSidebarOrder({ custom })} />}
      />
      <SidebarOrderError />
      <RegisteredSetting setting="general.tabBar"
        control={<Switch aria-label="Tab bar" checked={prefs.tabStrip} onCheckedChange={(v) => setPrefs({ tabStrip: v })} />}
      />
      <RegisteredSetting setting="general.branchSessions"
        control={
          <Segmented<"tabs" | "sidebar">
            aria-label="Sessions on a branch"
            value={prefs.tabStrip ? prefs.branchSessions : "sidebar"}
            disabled={!prefs.tabStrip}
            onChange={(v) => setPrefs({ branchSessions: v })}
            options={[
              { value: "tabs", label: "Tabs" },
              { value: "sidebar", label: "Sidebar" },
            ]}
          />
        }
      />
      <RegisteredSetting setting="general.statusBar"
        control={<Switch checked={status.settings.visible} onCheckedChange={(visible) => void setStatusSettings({ visible })} />}
      />
      <RegisteredSetting setting="general.usage"
        disabled={!status.settings.visible}
        control={<Switch checked={status.settings.usage} disabled={!status.settings.visible} onCheckedChange={(usage) => void setStatusSettings({ usage })} />}
      />
      <RegisteredSetting setting="general.resources"
        disabled={!status.settings.visible}
        control={<Switch checked={status.settings.resources} disabled={!status.settings.visible} onCheckedChange={(resources) => void setStatusSettings({ resources })} />}
      />
      <RegisteredSetting setting="general.usageDisplay"
        disabled={!status.settings.visible || !status.settings.usage}
        control={
          <Segmented
            aria-label="Usage display"
            disabled={!status.settings.visible || !status.settings.usage}
            value={status.settings.percent}
            onChange={(percent) => void setStatusSettings({ percent })}
            options={[
              { value: "used", label: "Used" },
              { value: "remaining", label: "Remaining" },
            ]}
          />
        }
      />
      <RegisteredSetting setting="general.usageRefresh"
        disabled={!status.settings.visible || !status.settings.usage}
        control={
          <Segmented
            aria-label="Usage auto-refresh interval"
            disabled={!status.settings.visible || !status.settings.usage}
            value={String(status.settings.usageRefreshMinutes)}
            onChange={(minutes) => void setStatusSettings({ usageRefreshMinutes: Number(minutes) })}
            options={USAGE_REFRESH_MINUTES.map((minutes) => ({ value: String(minutes), label: minutes === 0 ? "Off" : `${minutes} min` }))}
          />
        }
      />
      <RegisteredSetting setting="general.fixErrorsInstructions" stacked
        control={<textarea aria-label="Fix errors instructions" value={prefs.fixErrorsInstructions} maxLength={8000} rows={3}
          onChange={(event) => setPrefs({ fixErrorsInstructions: event.target.value })}
          placeholder="For example: run the affected tests before committing."
          className="w-full resize-y rounded-control border border-border-control bg-surface-subtle px-2.5 py-2 text-xs outline-none transition-colors focus:border-ring focus:ring-2 focus:ring-ring/20" />}
      />
      <RegisteredSetting setting="general.autocorrect"
        control={<Switch aria-label="Autocorrect" checked={prefs.autocorrect} onCheckedChange={(v) => setPrefs({ autocorrect: v })} />}
      />
      <RegisteredSetting setting="general.aiEditor"
        control={<Switch aria-label="AI Editor" checked={prefs.aiEditor} onCheckedChange={(v) => setPrefs({ aiEditor: v })} />}
      />
      {isMac && <RegisteredSetting setting="general.optionAsMeta"
        control={<Switch aria-label="Option key is Meta in terminals" checked={prefs.optionAsMeta} onCheckedChange={(v) => setPrefs({ optionAsMeta: v })} />}
      />}
      <SnippetManager />
      <RegisteredSetting setting="general.useWorktree"
        control={<Switch checked={prefs.useWorktree} onCheckedChange={(v) => setPrefs({ useWorktree: v })} />}
      />
      <CopyAgentConfigsRow />
      <QuickChatSettings />
      <LocalRuntimeSettings />
      <RegisteredSetting setting="general.startupDiagnostics" control={<Button variant="outline" size="sm" onClick={openStartupDiagnostics}>Inspect startup</Button>} />
    </div>
  );
}

const SIDEBAR_LINES = ["80%", "64%", "72%", "56%", "68%"];

/**
 * The window in miniature, drawn in a theme's own colours (design 17.07): a
 * sidebar with the traffic lights and five rows, then the chat with a
 * message, two lines of reply, an accent button beside a plain one, and the
 * composer. The tokens are that theme's, scoped by `data-theme` and
 * `data-mode`, so a palette change redraws its card with no second list.
 */
function ThemePreview({ theme, mode }: { theme: ThemeId; mode: "light" | "dark" }) {
  const edge = "1px solid var(--border)";
  const card = { background: "var(--surface-card)", border: edge };
  return (
    <span
      aria-hidden
      data-theme={theme}
      data-mode={mode}
      data-theme-preview
      className="flex h-[124px] w-[200px] overflow-hidden rounded-lg"
      style={{ background: "var(--surface-page)", border: edge }}
    >
      <span className="grid w-[54px] shrink-0 content-start gap-1.5 p-1.5" style={{ borderRight: edge }}>
        <span className="flex gap-0.5">
          {["#ff5f57", "#febc2e", "#28c840"].map((light) => <span key={light} className="size-1.5 rounded-full" style={{ background: light }} />)}
        </span>
        {SIDEBAR_LINES.map((width) => <span key={width} className="h-1.5 rounded" style={{ width, background: "var(--ink-muted)", opacity: 0.35 }} />)}
      </span>
      <span className="grid min-w-0 flex-1 content-start gap-1.5 p-2" style={{ background: "var(--surface-chat)" }}>
        <span className="ml-auto h-[18px] w-20 rounded" style={card} />
        <span className="h-[5px] w-[90%] rounded" style={{ background: "var(--ink-strong)", opacity: 0.6 }} />
        <span className="h-[5px] w-[70%] rounded" style={{ background: "var(--ink-strong)", opacity: 0.6 }} />
        <span className="flex gap-1">
          <span data-theme-accent className="h-2.5 w-[30px] rounded" style={{ background: "var(--accent)" }} />
          <span className="h-2.5 w-6 rounded" style={card} />
        </span>
        <span className="mt-1 h-6 rounded" style={card} />
      </span>
    </span>
  );
}

export function AppearanceTab() {
  const { theme, mode, resolvedMode } = useTheme();
  const prefs = usePrefs();
  const light = hasLightMode(theme);
  const toggleKeys = useKeymap()["app.toggleMode"][0];
  return (
    <div className="flex flex-col">
      <RegisteredSetting setting="appearance.theme"
        id="theme-label"
        stacked
        control={
          // Design 17.07: each card is a 200 by 124 drawing of the window in that theme, then its name and a caption.
          // The cards keep that size and wrap where the column is narrower than four of them.
          <div role="radiogroup" aria-labelledby="theme-label" className="-m-1.5 flex flex-wrap gap-x-0.5 gap-y-2">
            {THEMES.map((t) => (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={theme === t.id}
                data-theme-card={t.id}
                onClick={() => setTheme(t.id as ThemeId)}
                className={cn(
                  "group grid gap-1.5 rounded-xl border p-1.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                  theme === t.id ? "border-ring" : "border-transparent hover:border-border",
                )}
              >
                <ThemePreview theme={t.id} mode={hasLightMode(t.id) ? resolvedMode : "dark"} />
                <span className="px-0.5 text-xs font-medium leading-4">{t.name}</span>
                <span className="-mt-1 px-0.5 text-xs leading-4 text-faint">{t.caption}</span>
              </button>
            ))}
          </div>
        }
      />
      <RegisteredSetting setting="appearance.mode"
        description={light ? <>
          System follows {profile.osName}.
          {toggleKeys && <span className="mt-0.5 block text-faint">{bindingText(toggleKeys)} switches light and dark</span>}
        </> : "This theme has no light palette, so the mode control is disabled."}
        disabled={!light}
        stacked
        control={<ModeCards value={light ? mode : "dark"} disabled={!light} onChange={setMode} />}
      />
      <AppearanceAccentRow />
      <div className="flex flex-col gap-2 border-b border-hairline-strong py-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0 flex-1">
            <div className="text-sm font-medium text-foreground">Font scale</div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              Adjusts the reading scale for conversations and the workbench composer.
            </p>
          </div>
          <div className="shrink-0">
            <Segmented
              aria-label="Font scale"
              value={prefs.fontScale}
              onChange={(fontScale) => setPrefs({ fontScale })}
              options={[
                { value: "sm", label: "Small" },
                { value: "md", label: "Default" },
                { value: "lg", label: "Large" },
              ]}
            />
          </div>
        </div>
      </div>
      <AppearanceAccessibilityRows />
      <AppearanceTypographyRows />
      <AppearanceCodeMarkdownRows />
      <RegisteredSetting setting="appearance.colourLineCounts"
        control={<Switch aria-label="Colored sidebar diffs" checked={prefs.colourLineCounts} onCheckedChange={(colourLineCounts) => setPrefs({ colourLineCounts })} />}
      />
    </div>
  );
}

const MODES: { value: Mode; label: string; caption: string; icon: typeof Moon }[] = [
  { value: "dark", label: "Dark", caption: "Onyx dark workbench", icon: Moon },
  { value: "light", label: "Light", caption: "Crisp daylight surface", icon: Sun },
  { value: "system", label: "System", caption: "Matches OS appearance", icon: Monitor },
];

/** Appearance → Mode as calm Onyx Dark / Light / System cards. */
function ModeCards({ value, disabled, onChange }: { value: Mode; disabled: boolean; onChange: (mode: Mode) => void }) {
  return (
    <div role="radiogroup" aria-label="Mode" className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
      {MODES.map((m) => {
        const Icon = m.icon;
        const selected = value === m.value;
        return (
          <button
            key={m.value}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            onClick={() => onChange(m.value)}
            className={cn(
              "flex items-center gap-3 rounded-2xl border px-3.5 py-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50",
              selected
                ? "border-ring bg-selected text-foreground shadow-[inset_0_0_0_0.5px_var(--ring)]"
                : "border-hairline bg-veil-card text-muted-foreground hover:border-hairline-strong hover:bg-veil-raised hover:text-foreground",
            )}
          >
            <span className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-full",
              selected ? "bg-accent/15 text-accent" : "bg-veil-raised text-muted-foreground",
            )}>
              <Icon aria-hidden className="size-4" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-medium text-foreground">{m.label}</span>
              <span className="block truncate text-xs text-muted-foreground">{m.caption}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * The built-in browser runtime: the bundled agent-browser and the Chromium it
 * drives. A system Chrome is used when present; otherwise agent-browser can
 * download its own.
 */
function BrowserRuntimeRow() {
  const [status, setStatus] = useState<BrowserRuntimeStatus | null>(null);
  const [busy, setBusy] = useState<"check" | "install" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = async () => {
    setBusy("check");
    setError(null);
    try {
      setStatus(await api.browserRuntimeStatus());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  useEffect(() => {
    void refresh();
  }, []);
  const install = async () => {
    setBusy("install");
    setError(null);
    try {
      setStatus(await api.browserInstallBrowser());
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  };
  const description = !status
    ? "Checking the agent-browser runtime…"
    : !status.binary
      ? "The agent-browser runtime is not bundled with this build. Agents cannot open browser tabs until it is."
      : !status.browser
        ? `agent-browser ${status.version ?? "?"} is ready, but no Chrome or Chromium was found. Install one for agents to drive.`
        : `agent-browser ${status.version ?? "?"} drives ${status.browser}. Agents open tabs with terminalx tab create.`;
  return (
    <>
      <RegisteredSetting setting="general.browser"
        description={description}
        control={
          status?.binary && !status.browser ? (
            <Button size="sm" variant="outline" disabled={busy != null} onClick={() => void install()}>
              {busy === "install" ? <Loader2 className="animate-spin" /> : null}
              Install Chromium
            </Button>
          ) : (
            <Button size="sm" variant="outline" disabled={busy != null} onClick={() => void refresh()}>
              {busy === "check" ? <Loader2 className="animate-spin" /> : status?.browser ? <Check /> : <RefreshCw />}
              {status?.browser ? "Ready" : "Re-check"}
            </Button>
          )
        }
      />
      {error && <div className="-mt-2 mb-3 text-xs text-destructive">{error}</div>}
    </>
  );
}

/** What is installed, where, and how to get the rest. Nothing is installed by the app. */
export function AgentsTab({ onOpenSkills, showIntroduction = true }: { onOpenSkills?: () => void; showIntroduction?: boolean }) {
  const prefs = usePrefs();
  const store = useSessionStore();
  const [busy, setBusy] = useState(false);
  const [checkRun, setCheckRun] = useState(0);
  const [skill, setSkill] = useState<SkillInstallStatus | null>(null);
  const [skillBusy, setSkillBusy] = useState(false);
  const [skillError, setSkillError] = useState<string | null>(null);
  useEffect(() => {
    api.cliSkillStatus().then(setSkill).catch((error) => setSkillError(errorMessage(error)));
  }, []);
  const installSkill = async () => {
    setSkillBusy(true);
    setSkillError(null);
    try {
      setSkill(await api.installCliSkill());
    } catch (error) {
      setSkillError(errorMessage(error));
    } finally {
      setSkillBusy(false);
    }
  };
  const recheck = async () => {
    setBusy(true);
    try {
      await refreshHarnesses();
      setCheckRun((run) => run + 1);
    } catch {
      setSkillError("Could not re-check installed agents. Try again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-3">
      {showIntroduction && <SettingsDescription section="agents" />}
      <RegisteredSetting setting="agents.setup"><div>
        <AgentsPanel harnesses={store.harnesses} checkRun={checkRun} busy={busy} onRecheck={() => void recheck()} />
      </div></RegisteredSetting>
      {onOpenSkills && (
        <RegisteredSetting setting="agents.skills"
          control={
            <Button size="sm" variant="outline" onClick={onOpenSkills}>
              Open skills <ExternalLink />
            </Button>
          }
        />
      )}
      <RegisteredSetting setting="agents.cliSkill"><div className="tx-card-calm flex items-center justify-between gap-3 px-3.5 py-3">
        <div className="min-w-0">
          <div className="text-sm font-medium">TerminalX agent skill</div>
          <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
            Install the terminalx-cli and computer-use discovery stubs for Claude Code and Codex. The CLI serves the complete version-matched guides.
          </p>
          {skillError && <div className="mt-1 text-xs text-destructive">{skillError}</div>}
        </div>
        <Button size="sm" variant="outline" disabled={skillBusy || skill?.installed} onClick={() => void installSkill()}>
          {skillBusy ? <Loader2 className="animate-spin" /> : skill?.installed ? <Check /> : null}
          {skill?.installed ? "Installed" : "Install skill"}
        </Button>
      </div></RegisteredSetting>
      <RegisteredSetting setting="agents.followUps" control={
        <span className="relative inline-flex h-8 items-center rounded-full border border-border-control bg-surface-subtle text-xs transition-colors hover:bg-surface-hover focus-within:ring-2 focus-within:ring-ring/40">
          <select aria-label="Follow-ups while the agent works" value={prefs.followUps} onChange={e => setPrefs({ followUps: e.target.value as "now" | "hold" })} className="h-full cursor-default appearance-none bg-transparent pl-3.5 pr-8 text-xs text-foreground outline-none">
            <option value="now">Send to the agent now</option>
            <option value="hold">Hold until the turn ends</option>
          </select>
          <ChevronsUpDown aria-hidden className="pointer-events-none absolute right-2.5 size-3.5 text-faint" />
        </span>
      } />
      <AgentIdleSettings />
      <CommandApprovalSettings />
      <ArchiveIdleSettings />
    </div>
  );
}

/** Connections: GitHub, Linear OAuth/API key (PRO-161, PRO-260) and cloud port forwarding (PRO-189). */
export function IntegrationsTab() {
  const { revision } = useSettingsFile();
  const account = useAccount().status;
  const activeOrgId = account.state === "signed-in" ? account.identity?.organizationId ?? null : null;
  const [githubIdentity, setGithubIdentity] = useState<AccountGithubIdentity | null>(null);
  const [githubManageOpen, setGithubManageOpen] = useState(false);
  const experimentalSettings = useExperimentalSettings();
  const jiraOn = experimentalSettings?.jira === true;
  const gitlabOn = experimentalSettings?.gitlab === true;

  const loadGithub = async (refresh = false) => {
    try {
      const next = await gh.accountIdentity(refresh);
      if (next && typeof next === "object") setGithubIdentity(next);
    } catch {
      // Ignore in minimal test harnesses.
    }
  };

  useEffect(() => {
    void loadGithub(false);
  }, [revision]);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col divide-y divide-hairline">
        <div className="pb-1 text-xs font-medium uppercase tracking-wide text-faint">Accounts</div>
        <RegisteredSetting setting="integrations.github">
          <div className="py-3">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-xs font-medium">
                  <span>GitHub</span>
                  {githubIdentity?.login && (
                    <span className="inline-flex items-center gap-1 text-2xs font-normal text-add">
                      <Check className="size-3" /> {githubIdentity.login}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {githubIdentity?.login
                    ? `Signed in as ${githubIdentity.login} via ${githubIdentity.source === "pat" ? "personal access token" : "GitHub CLI"}.`
                    : "Issues and pull requests go through the GitHub CLI or a personal access token."}
                </p>
              </div>
              <Button size="sm" variant="outline" className="shrink-0" onClick={() => setGithubManageOpen(true)}>
                Manage
              </Button>
            </div>
            <LocalGitHubConnection />
            <GitHubSignInSheet
              open={githubManageOpen}
              identity={githubIdentity}
              activeOrganizationId={activeOrgId}
              onClose={() => setGithubManageOpen(false)}
              onIdentityChanged={() => loadGithub(true)}
            />
          </div>
        </RegisteredSetting>
        <RegisteredSetting setting="integrations.linear">
          <div>
            <LinearAccountRow variant="connections" revision={revision} />
          </div>
        </RegisteredSetting>
        {jiraOn && (
          <RegisteredSetting setting="integrations.jira">
            <div>
              <JiraAccountRow revision={revision} />
            </div>
          </RegisteredSetting>
        )}
        {gitlabOn && (
          <RegisteredSetting setting="integrations.gitlab">
            <div className="py-3">
              <div className="text-xs font-medium">GitLab</div>
              <p className="mt-0.5 text-xs text-muted-foreground">Merge requests go through the GitLab CLI (glab). Sign in with <code className="font-mono">glab auth login</code> in a terminal.</p>
              <LocalGitLabConnection />
            </div>
          </RegisteredSetting>
        )}
      </div>

      <PortForwardingSettings revision={revision} />
    </div>
  );
}

export function AboutTab({ row }: { row?: string | null }) {
  const [version, setVersion] = useState("");
  const [showDiagnostics, setShowDiagnostics] = useState(() => row === "about.diagnostics");
  useEffect(() => {
    getVersion()
      .then((value) => setVersion(typeof value === "string" ? value : value != null ? String(value) : "dev"))
      .catch(() => setVersion("dev"));
  }, []);
  useEffect(() => {
    if (row === "about.diagnostics") setShowDiagnostics(true);
    else if (row) setShowDiagnostics(false);
  }, [row]);

  if (showDiagnostics) {
    return (
      <RegisteredSetting setting="about.diagnostics">
        <div>
          <LocalDiagnosticsPage onBack={() => setShowDiagnostics(false)} />
        </div>
      </RegisteredSetting>
    );
  }

  return (
    <div className="flex flex-col gap-4 text-sm">
      <RegisteredSetting setting="about.version"><div className="tx-card-calm p-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="text-base font-semibold tracking-tight text-foreground">TerminalX</div>
          <span className="tx-status-pill tx-pill-neutral text-2xs tabular-nums">Version {version || "…"}</span>
        </div>
        <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">A workbench for coding agents. Every session is a git worktree; every tab is an agent.</p>
        <p className="mt-2.5 text-xs text-faint">
          MIT licensed.{" "}
          <button
            type="button"
            className="inline-flex items-center gap-1 underline decoration-hairline-strong underline-offset-2 transition-colors hover:text-foreground"
            onClick={() => void openExternalWebUrl(repoFile("THIRD-PARTY-NOTICES.md"))}
          >
            Third-party notices <ExternalLink className="size-3" />
          </button>
        </p>
      </div></RegisteredSetting>

      <AboutUpdatesSection version={version} />

      <RegisteredSetting setting="about.supportReport" control={<Button variant="outline" size="sm" onClick={openSupportReport}>Prepare report</Button>} />

      <AboutHelpSection onOpenDiagnostics={() => setShowDiagnostics(true)} />

      <div>
        <div className="mb-1.5 text-2xs font-medium uppercase tracking-[0.07em] text-faint">What&apos;s new</div>
        <RegisteredSetting setting="about.changelog"><Changelog /></RegisteredSetting>
      </div>
    </div>
  );
}

/** The changelog, split at its releases (`## 0.2.25`), newest first. */
const RELEASES = changelog.replace(/^# TerminalX changelog\s*/m, "").split(/\n(?=## )/).filter((part) => part.trim());
/** Unreleased (when there is one) and the newest release open the page; the rest wait to be asked for. */
const FIRST_SHOWN = RELEASES[0]?.startsWith("## Unreleased") ? 2 : 1;

/**
 * What's new: the latest notes, then the earlier releases on request. The
 * whole file is 28 releases of Markdown, which took About two thirds of a
 * second to draw every time it opened.
 */
function Changelog() {
  const [all, setAll] = useState(false);
  const earlier = RELEASES.length - FIRST_SHOWN;
  return (
    <div className="flex flex-col gap-2">
      <div className="tx-card-calm prose-chat px-4 py-3 text-xs">
        <Markdown text={(all ? RELEASES : RELEASES.slice(0, FIRST_SHOWN)).join("\n")} webLinksOnly remoteImages={false} />
      </div>
      {!all && earlier > 0 && (
        <Button variant="ghost" size="sm" className="self-start" onClick={() => setAll(true)}>
          Show earlier releases ({earlier})
        </Button>
      )}
    </div>
  );
}
