import { openSupportReport } from "@/components/SupportReportDialog";
import { SettingsFileRow } from "./SettingsFile";
import { useSettingsFile } from "@/lib/settingsFile";
import { saveSidebarOrder, useSidebarOrder } from "@/lib/sidebarOrder";
import { SidebarOrderError } from "@/components/layout/SidebarSort";
import { RegisteredSetting } from "./settingsRegistry";
import { useEffect, useState, useSyncExternalStore } from "react";
import { Check, ChevronRight, ChevronsUpDown, ExternalLink, Monitor, Moon, RefreshCw, Search, Sun } from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { bindingText, useKeymap } from "@/lib/shortcuts";
import { isMac, profile } from "@/lib/platform";
import { getVersion } from "@tauri-apps/api/app";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { OnyxSelect } from "@/components/ui/select";
import { AI_EDITOR_MODELS, resolveEnglishVariant, type AiEditorModelId, type EnglishVariantPref } from "@/lib/aiEdit";
import { LocalGitHubConnection, LocalGitLabConnection } from "@/components/changes/GitRecovery";
import { AgentsPanel } from "./AgentsPanel";
import { AgentUpdatesSettings } from "./AgentUpdatesSettings";
import { Markdown } from "@/components/chat/Markdown";
import { cn } from "@/lib/cn";
import { ACCENTS, CONTRAST_LEVELS, THEMES, THEME_DEFAULT_ACCENT, effectiveAccent, hasLightMode, setAccent, setContrast, setMode, setTheme, useTheme, type AccentSwatchId, type ContrastLevel, type Mode, type ThemeId } from "@/lib/theme";
import { UI_FONTS, setUiFont, useUiFont, type UiFontId } from "@/lib/uiFont";
import { codeThemeTokens } from "@/lib/codeThemes";
import { resolveCodeFont } from "@/lib/fonts";
import { OpenSettingsFileButton } from "./SettingSources";
import { CLOUD_CONTROL_HAS_SETTING, CLOUD_CONTROL_POLICY, CLOUD_CONTROL_SETTING, cloudControlEnabled, loadCloudControlSetting, requestCloudControlSetting, subscribeCloudControlSetting } from "@/lib/cloudControl";
import { setPrefs, usePrefs, type ContextQuotaIndicator, type ConversationWidth } from "@/lib/prefs";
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
import { setSidebarVisibilityOverrides, useResolvedSidebarVisibility } from "@/components/layout/ProjectRail";
import { useAccount } from "@/lib/account";
import { AgentFailoverSettings } from "./AgentFailoverSettings";
import { AgentIdleSettings } from "./AgentIdleSettings";
import { CommandApprovalSettings } from "./CommandApprovalSettings";
import { ArchiveIdleSettings } from "./ArchiveIdleSettings";
import { LocalRuntimeSettings } from "./LocalRuntimeSettings";
import { LayeredConfiguration } from "./LayeredConfiguration";
import { openStartupDiagnostics } from "@/lib/startupDiagnostics";
import { openQuickSetup } from "@/lib/quickSetup";
import { QuickChatSettings } from "./FloatingWindowSettings";
import { CopyAgentConfigsRow } from "./AgentConfigsDialog";
import { SnippetManager } from "./SnippetManager";
import { AppearanceAccentRow } from "./AppearanceAccentRow";
import { AppearanceAccessibilityRows } from "./AppearanceAccessibilityRows";
import { AppearanceTypographyRows } from "./AppearanceTypographyRows";
import { AppearanceCodeMarkdownRows } from "./AppearanceCodeMarkdownRows";
import {
  FollowUpsRow,
  HideSycophanticOpenerRow,
  LongPasteAsAttachmentRow,
  RestartWhenIdleRow,
  RichComposerRow,
  SendKeyRow,
} from "./GeneralBehaviorSettings";
import { AboutHelpSection, AboutUpdatesSection } from "./AboutUpdateSection";
import { LocalDiagnosticsPage } from "./LocalDiagnosticsPage";
import { SystemPowerRows } from "./SystemPowerSettings";
import { TeamArtifactsPublishSetting } from "@/components/teamArtifacts/PublishSetting";
import { teamArtifactOrg } from "@/lib/teamArtifacts";
import {
  SETTINGS_PILL_SELECT_CLASS,
  SETTINGS_PILL_SELECT_WRAPPER_CLASS,
  SettingsCardGroup,
} from "./SettingsCard";

export const AGENTS_SUBTITLE = "Manage installed agent CLIs, sign-ins, and execution defaults.";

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
    <div className="flex flex-col gap-6">
      <SettingsCardGroup title="Links & Browser">
        <RegisteredSetting setting="general.websiteLinks" control={<Segmented aria-label="Website links" value={prefs.linkBrowser} onChange={(v) => setPrefs({ linkBrowser: v, linkBrowserChosen: true })} options={[{ value: "ask", label: "Ask every time" }, { value: "system", label: "System Browser" }, { value: "terminalx", label: "TerminalX Browser" }]} />} />
        <RegisteredSetting setting="general.linkActions" control={<Switch checked={prefs.linkActions} onCheckedChange={(v) => setPrefs({ linkActions: v })} />} />
        <BrowserRuntimeRow />
      </SettingsCardGroup>

      <SettingsCardGroup title="Input">
        <SendKeyRow />
        <FollowUpsRow />
        <LongPasteAsAttachmentRow />
        <RichComposerRow />
      </SettingsCardGroup>

      <SettingsCardGroup title="Agent & CLI">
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
          <p role="status" data-testid="cloud-control-reason" className="px-4 py-2.5 text-xs text-warning">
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
            <Button size="sm" variant="outline" className="rounded-full" disabled={cliBusy || cli?.installed} onClick={() => void installCli()}>
              {cliBusy ? <ProcessingMark size="icon" tone="current" decorative /> : cli?.installed ? <Check /> : null}
              {cli?.installed ? "Installed" : "Install"}
            </Button>
          }
        />
        {cliError && <div className="px-4 py-2.5 text-xs text-destructive">{cliError}</div>}
        <div className="[&_button]:rounded-full">
          <CopyAgentConfigsRow />
        </div>
      </SettingsCardGroup>

      <SettingsCardGroup title="Transcript & Workspace">
        <RegisteredSetting setting="general.animations"
          control={<Switch checked={prefs.animations} onCheckedChange={(v) => setPrefs({ animations: v })} />}
        />
        <HideSycophanticOpenerRow />
        <RegisteredSetting setting="general.foldToolCalls"
          control={<Switch checked={prefs.foldToolCalls} onCheckedChange={(v) => setPrefs({ foldToolCalls: v })} />}
        />
        <RegisteredSetting setting="general.turnChanges"
          control={<Switch aria-label="Show files changed" checked={prefs.turnChanges} onCheckedChange={(v) => setPrefs({ turnChanges: v })} />}
        />
        <RegisteredSetting setting="general.sidebarProviderIcons"
          control={<Switch aria-label="Sidebar provider icons" checked={prefs.sidebarProviderIcons} onCheckedChange={(v) => setPrefs({ sidebarProviderIcons: v })} />}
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
            className="w-full resize-y rounded-xl border border-hairline-strong bg-well px-3 py-2 text-xs outline-none transition-colors focus:border-ring focus:ring-2 focus:ring-ring/20" />}
        />
        <RegisteredSetting setting="general.useWorktree"
          control={<Switch checked={prefs.useWorktree} onCheckedChange={(v) => setPrefs({ useWorktree: v })} />}
        />
        <div className="px-4 py-0.5 [&_button]:rounded-full">
          <SnippetManager />
        </div>
      </SettingsCardGroup>

      <SettingsCardGroup title="Writing">
        <RegisteredSetting setting="general.autocorrect"
          control={<Switch aria-label="Spell check while typing" checked={prefs.autocorrect} onCheckedChange={(v) => setPrefs({ autocorrect: v })} />}
        />
        <RegisteredSetting setting="general.aiEditor"
          control={<Switch aria-label="AI Editor" checked={prefs.aiEditor} onCheckedChange={(v) => setPrefs({ aiEditor: v })} />}
        />
        <RegisteredSetting setting="general.aiEditorModel"
          disabled={!prefs.aiEditor}
          control={
            <OnyxSelect
              variant="compact"
              aria-label="AI Editor model"
              disabled={!prefs.aiEditor}
              value={prefs.aiEditorModel}
              onValueChange={(v) => setPrefs({ aiEditorModel: v as AiEditorModelId })}
              options={AI_EDITOR_MODELS.map((m) => ({
                value: m.id,
                label: m.id === "claude:haiku" ? `${m.label} (default)` : m.label,
              }))}
              className="h-7 min-w-44 border-border-control bg-well text-xs"
            />
          }
        />
        <RegisteredSetting setting="general.englishVariant"
          disabled={!prefs.aiEditor}
          control={
            <Segmented<EnglishVariantPref>
              aria-label="English variant"
              disabled={!prefs.aiEditor}
              value={prefs.englishVariant}
              onChange={(v) => setPrefs({ englishVariant: v })}
              options={[
                { value: "system", label: `System (${resolveEnglishVariant("system") === "en-GB" ? "UK" : "US"})` },
                { value: "en-US", label: "US" },
                { value: "en-GB", label: "UK" },
              ]}
            />
          }
        />
      </SettingsCardGroup>

      <div className="[&>section]:mt-0">
        <QuickChatSettings />
      </div>

      <SettingsCardGroup title="System & Power">
        <SystemPowerRows />
        <RestartWhenIdleRow setting="general.restartWhenIdle" />
        {isMac && <RegisteredSetting setting="general.optionAsMeta"
          control={<Switch aria-label="Option key is Meta in terminals" checked={prefs.optionAsMeta} onCheckedChange={(v) => setPrefs({ optionAsMeta: v })} />}
        />}
        <ComputerUseRows />
        <LocalRuntimeSettings />
      </SettingsCardGroup>

      <SettingsCardGroup title="Configuration">
        <SettingsFileRow />
        <LayeredConfiguration />
        <RegisteredSetting
          setting="general.quickSetup"
          description={
            prefs.onboardingStatus === "completed"
              ? "Completed. Reopen the 60-second guided setup anytime to re-check agents, SSH hosts, or starter defaults."
              : prefs.onboardingStatus === "dismissed"
                ? "Dismissed. Reopen the 60-second guided setup anytime to check agents, SSH hosts, or starter defaults."
                : "Run the 60-second guided setup to check coding agents, discover SSH hosts, and choose starter model defaults."
          }
          control={
            <Button
              variant="outline"
              size="sm"
              className="rounded-full"
              data-testid="settings-open-quick-setup"
              onClick={openQuickSetup}
            >
              Run Quick Setup
            </Button>
          }
        />
        <RegisteredSetting setting="general.startupDiagnostics" control={<Button variant="outline" size="sm" className="rounded-full" onClick={openStartupDiagnostics}>Inspect startup</Button>} />
      </SettingsCardGroup>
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

const THEME_PALETTE_HEX: Record<ThemeId, {
  dark: { background: string; foreground: string; accent: string };
  light: { background: string; foreground: string; accent: string };
}> = {
  den: {
    dark: { background: "#070708", foreground: "#FFFFFF", accent: "#2F71E3" },
    light: { background: "#FFFFFF", foreground: "#111114", accent: "#2F71E3" },
  },
  slate: {
    dark: { background: "#14171C", foreground: "#F4F6FA", accent: "#6CA6F8" },
    light: { background: "#F5F7FA", foreground: "#151922", accent: "#2F6CE5" },
  },
  moss: {
    dark: { background: "#111613", foreground: "#F2F7F4", accent: "#5EC98E" },
    light: { background: "#F4F7F5", foreground: "#141D18", accent: "#257A4E" },
  },
  ember: {
    dark: { background: "#171012", foreground: "#FAF3F4", accent: "#EE7D6E" },
    light: { background: "#171012", foreground: "#FAF3F4", accent: "#EE7D6E" },
  },
};

const ACCENT_HEX: Record<AccentSwatchId, { dark: string; light: string }> = {
  amber: { dark: "#E5A54B", light: "#9E6200" },
  blue: { dark: "#2F71E3", light: "#2B66D1" },
  emerald: { dark: "#58C688", light: "#1F7A4D" },
  coral: { dark: "#EE7A64", light: "#B8422B" },
  violet: { dark: "#A98AF8", light: "#6A42C6" },
  teal: { dark: "#4EBFC2", light: "#1A767A" },
  rose: { dark: "#EC7A9A", light: "#B2375B" },
};

function PillToggle<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  disabled,
}: {
  value: T;
  onChange: (next: T) => void;
  options: readonly { value: T; label: string }[];
  ariaLabel: string;
  disabled?: boolean;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={ariaLabel}
      className="inline-flex h-8 items-center rounded-full border border-hairline bg-well p-0.5"
    >
      {options.map((option) => {
        const selected = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            className={cn(
              "inline-flex h-7 items-center rounded-full px-3 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50",
              selected
                ? "bg-selected text-foreground shadow-[inset_0_0_0_0.5px_var(--border)]"
                : "text-muted-foreground hover:text-foreground",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

function SwatchPill({ color, hex, interactive, onClick, ariaLabel, ariaExpanded }: {
  color: string;
  hex: string;
  interactive?: boolean;
  onClick?: () => void;
  ariaLabel?: string;
  ariaExpanded?: boolean;
}) {
  const inner = (
    <>
      <span
        aria-hidden
        className="size-3.5 shrink-0 rounded-[4px] border border-hairline-strong"
        style={{ backgroundColor: color }}
      />
      <span className="font-mono text-xs uppercase tracking-tight text-foreground">{hex}</span>
    </>
  );
  if (interactive && onClick) {
    return (
      <button
        type="button"
        aria-label={ariaLabel}
        aria-expanded={ariaExpanded}
        onClick={onClick}
        className="inline-flex h-8 min-w-[7.25rem] items-center gap-2 rounded-full border border-hairline-strong bg-well px-3 text-xs outline-none transition-colors hover:bg-surface-hover focus-visible:ring-2 focus-visible:ring-ring/40"
      >
        {inner}
      </button>
    );
  }
  return (
    <span className="inline-flex h-8 min-w-[7.25rem] items-center gap-2 rounded-full border border-hairline-strong bg-well px-3 text-xs">
      {inner}
    </span>
  );
}

export function AppearanceTab({ onOpenSearch }: { onOpenSearch?: () => void } = {}) {
  const { theme, mode, resolvedMode, accent, contrast } = useTheme();
  const prefs = usePrefs();
  const status = useStatus();
  const sidebarVisibility = useResolvedSidebarVisibility();
  const light = hasLightMode(theme);
  const toggleKeys = useKeymap()["app.toggleMode"][0];
  const uiFont = useUiFont();
  const [accentPickerOpen, setAccentPickerOpen] = useState(false);

  const palette = THEME_PALETTE_HEX[theme][resolvedMode];
  const activeAccentSwatch = effectiveAccent(theme, accent);
  const activeAccentHex = accent === "default" ? palette.accent : ACCENT_HEX[activeAccentSwatch][resolvedMode];
  const activeAccentColor = accent === "default"
    ? palette.accent
    : (ACCENTS.find((item) => item.id === activeAccentSwatch)?.[resolvedMode === "dark" ? "swatchDark" : "swatchLight"] ?? palette.accent);
  const codeTokens = codeThemeTokens(prefs.codeTheme, resolvedMode);
  const codeFont = resolveCodeFont(prefs.codeFont, prefs.codeFontCustom);

  return (
    <div className="flex flex-col" data-testid="appearance-tab">
      <div className="flex flex-col gap-6">
        {/* Chat */}
        <section aria-label="Chat appearance">
          <h3 className="mb-2 text-xs font-medium text-foreground">Chat</h3>
          <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
            <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
              <div className="min-w-0 flex-1">
                <div className="text-sm font-medium text-foreground">Conversation steps</div>
                <p className="mt-0.5 text-xs text-muted-foreground">Choose how much detail is shown during a conversation.</p>
              </div>
              <PillToggle<"default" | "verbose">
                ariaLabel="Conversation steps"
                value={prefs.foldToolCalls ? "default" : "verbose"}
                onChange={(next) => setPrefs({ foldToolCalls: next === "default" })}
                options={[
                  { value: "default", label: "Default" },
                  { value: "verbose", label: "Verbose" },
                ]}
              />
            </div>
          </div>
        </section>

        {/* Appearance */}
        <section aria-label="Display appearance">
          <h3 className="mb-2 text-xs font-medium text-foreground">Appearance</h3>
          <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="text-sm font-medium text-foreground">Theme</div>
              <div
                role="radiogroup"
                aria-label="Theme mode"
                className="inline-flex h-8 items-center rounded-full border border-hairline bg-well p-0.5"
              >
                {([
                  { value: "system", label: "System", icon: Monitor },
                  { value: "light", label: "Light", icon: Sun },
                  { value: "dark", label: "Dark", icon: Moon },
                ] as const).map((item) => {
                  const Icon = item.icon;
                  const activeMode = light ? mode : "dark";
                  const selected = activeMode === item.value;
                  return (
                    <button
                      key={item.value}
                      type="button"
                      role="radio"
                      aria-label={item.label}
                      aria-checked={selected}
                      title={item.label}
                      disabled={!light}
                      onClick={() => setMode(item.value)}
                      className={cn(
                        "inline-flex size-7 items-center justify-center rounded-full transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:cursor-not-allowed disabled:opacity-50",
                        selected
                          ? "bg-selected text-foreground shadow-[inset_0_0_0_0.5px_var(--border)]"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <Icon aria-hidden className="size-3.5" />
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="text-sm font-medium text-foreground">Contrast</div>
              <PillToggle<ContrastLevel>
                ariaLabel="Contrast"
                value={contrast}
                onChange={setContrast}
                options={CONTRAST_LEVELS.map((level) => ({ value: level.id, label: level.label }))}
              />
            </div>

            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="text-sm font-medium text-foreground">Font</div>
              <span className="relative inline-flex h-8 min-w-[8.75rem] items-center rounded-full border border-hairline-strong bg-well text-xs transition-colors hover:bg-surface-hover focus-within:ring-2 focus-within:ring-ring/40">
                <select
                  aria-label="Interface font"
                  value={uiFont}
                  onChange={(event) => setUiFont(event.target.value as UiFontId)}
                  className="h-full w-full cursor-default appearance-none bg-transparent pl-3.5 pr-8 text-xs text-foreground outline-none"
                >
                  {UI_FONTS.map((font) => (
                    <option key={font.id} value={font.id}>{font.label}</option>
                  ))}
                </select>
                <ChevronsUpDown aria-hidden className="pointer-events-none absolute right-2.5 size-3.5 text-faint" />
              </span>
            </div>

            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="text-sm font-medium text-foreground">Font size</div>
              <span className="relative inline-flex h-8 min-w-[8.75rem] items-center rounded-full border border-hairline-strong bg-well text-xs transition-colors hover:bg-surface-hover focus-within:ring-2 focus-within:ring-ring/40">
                <select
                  aria-label="Font size"
                  value={prefs.fontScale}
                  onChange={(event) => setPrefs({ fontScale: event.target.value as "sm" | "md" | "lg" })}
                  className="h-full w-full cursor-default appearance-none bg-transparent pl-3.5 pr-8 text-xs tabular-nums text-foreground outline-none"
                >
                  <option value="sm">12px</option>
                  <option value="md">14px</option>
                  <option value="lg">16px</option>
                </select>
                <ChevronsUpDown aria-hidden className="pointer-events-none absolute right-2.5 size-3.5 text-faint" />
              </span>
            </div>
          </div>
        </section>

        {/* Dark Theme / Light Theme */}
        <section aria-label={resolvedMode === "dark" ? "Dark Theme" : "Light Theme"}>
          <h3 className="mb-2 text-xs font-medium text-foreground">{resolvedMode === "dark" ? "Dark Theme" : "Light Theme"}</h3>
          <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="text-sm font-medium text-foreground">Preset</div>
              <span className="relative inline-flex h-8 min-w-[8.75rem] items-center rounded-full border border-hairline-strong bg-well text-xs transition-colors hover:bg-surface-hover focus-within:ring-2 focus-within:ring-ring/40">
                <select
                  aria-label="Theme preset"
                  value={theme}
                  onChange={(event) => setTheme(event.target.value as ThemeId)}
                  className="h-full w-full cursor-default appearance-none bg-transparent pl-3.5 pr-8 text-xs text-foreground outline-none"
                >
                  <option value="den">{resolvedMode === "dark" ? "Default Dark" : "Default Light"}</option>
                  <option value="slate">Slate</option>
                  <option value="moss">Moss</option>
                  <option value="ember">Ember</option>
                </select>
                <ChevronsUpDown aria-hidden className="pointer-events-none absolute right-2.5 size-3.5 text-faint" />
              </span>
            </div>

            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="text-sm font-medium text-foreground">Background</div>
              <SwatchPill color={palette.background} hex={palette.background} />
            </div>

            <div className="flex items-center justify-between gap-4 px-4 py-3">
              <div className="text-sm font-medium text-foreground">Foreground</div>
              <SwatchPill color={palette.foreground} hex={palette.foreground} />
            </div>

            <div className="flex flex-col">
              <div className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="text-sm font-medium text-foreground">Accent</div>
                <SwatchPill
                  color={activeAccentColor}
                  hex={activeAccentHex}
                  interactive
                  ariaLabel="Choose accent color"
                  ariaExpanded={accentPickerOpen}
                  onClick={() => setAccentPickerOpen((open) => !open)}
                />
              </div>
              {accentPickerOpen && (
                <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-hairline/60 bg-well/40 px-4 py-2.5">
                  {ACCENTS.map((item) => {
                    const isDefault = item.id === THEME_DEFAULT_ACCENT[theme];
                    const selected = activeAccentSwatch === item.id;
                    const swatch = resolvedMode === "dark" ? item.swatchDark : item.swatchLight;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        title={isDefault ? `${item.name} (Theme default)` : item.name}
                        aria-label={`Select ${item.name} accent`}
                        aria-pressed={selected}
                        onClick={() => setAccent(isDefault ? "default" : item.id)}
                        className={cn(
                          "inline-flex size-6 items-center justify-center rounded-full border transition-transform outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                          selected ? "scale-105 border-foreground" : "border-hairline-strong hover:scale-105",
                        )}
                        style={{ backgroundColor: swatch }}
                      >
                        {selected && <Check aria-hidden className={cn("size-3", resolvedMode === "dark" ? "text-black" : "text-white")} />}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <details className="group/preview px-4 py-2.5">
              <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
                <span>Code Preview</span>
                <ChevronRight aria-hidden className="size-3 transition-transform group-open/preview:rotate-90" />
              </summary>
              <pre
                className="mt-2.5 overflow-x-auto rounded-lg border border-hairline px-3 py-2 text-xs leading-relaxed"
                style={{
                  backgroundColor: codeTokens.background,
                  color: codeTokens.foreground,
                  fontFamily: codeFont.fontFamily,
                }}
              >
                <code>
                  <span style={{ color: codeTokens.keyword }}>export function</span>{" "}
                  <span style={{ color: codeTokens.function }}>resolveTheme</span>
                  {"("}
                  <span style={{ color: codeTokens.property }}>mode</span>
                  {") { "}
                  <span style={{ color: codeTokens.keyword }}>return</span>{" "}
                  <span style={{ color: codeTokens.string }}>&quot;{theme}&quot;</span>
                  {"; }"}
                </code>
              </pre>
            </details>
          </div>
        </section>
      </div>

      {/* Collapsible Advanced Settings fold — keeps every legacy theme card, accessibility, typography, sidebar/status bar toggle, and settings.json intact */}
      <details data-testid="appearance-advanced-settings" className="group mt-6">
        <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground [&::-webkit-details-marker]:hidden">
          <span>Advanced Settings</span>
          <ChevronRight aria-hidden className="size-3.5 transition-transform group-open:rotate-90" />
        </summary>

        <div className="mt-4 flex flex-col gap-6 border-t border-hairline pt-4">
          {/* Chat layout */}
          <section aria-label="Chat layout" data-testid="appearance-chat-layout-section">
            <h3 className="mb-2 text-xs font-medium text-foreground">Chat layout</h3>
            <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
              <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-foreground">Chat layout</div>
                  <p className="mt-0.5 text-xs text-muted-foreground">Wide puts your prompt as a full-width card. Chat right-aligns it like a message.</p>
                </div>
                <Segmented<"wide" | "chat">
                  aria-label="Chat layout"
                  value={prefs.transcriptLayout}
                  onChange={(transcriptLayout) => setPrefs({ transcriptLayout })}
                  options={[
                    { value: "wide", label: "Wide" },
                    { value: "chat", label: "Chat" },
                  ]}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-foreground">Conversation width</div>
                  <p className="mt-0.5 text-xs text-muted-foreground">Adjust the maximum reading width of transcripts and the composer.</p>
                </div>
                <Segmented<ConversationWidth>
                  aria-label="Conversation width"
                  value={prefs.conversationWidth}
                  onChange={(conversationWidth) => setPrefs({ conversationWidth })}
                  options={[
                    { value: "compact", label: "Compact" },
                    { value: "default", label: "Default" },
                    { value: "wide", label: "Wide" },
                    { value: "full", label: "Full" },
                  ]}
                />
              </div>
            </div>
          </section>

          {/* Context and quota indicator */}
          <section aria-label="Context and quota indicator" data-testid="appearance-context-quota-section">
            <h3 className="mb-2 text-xs font-medium text-foreground">Context and quota indicator</h3>
            <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-veil-card/40">
              <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5">
                <div className="min-w-0 flex-1">
                  <div className="text-sm font-medium text-foreground">Context and quota indicator</div>
                  <p className="mt-0.5 text-xs text-muted-foreground">Show context window and quota usage directly in the composer toolbar, inside the + menu, or hide it.</p>
                </div>
                <Segmented<ContextQuotaIndicator>
                  aria-label="Context and quota indicator"
                  value={prefs.contextQuotaIndicator}
                  onChange={(contextQuotaIndicator) => setPrefs({ contextQuotaIndicator })}
                  options={[
                    { value: "off", label: "Off" },
                    { value: "menu", label: "Menu" },
                    { value: "inline", label: "Inline" },
                  ]}
                />
              </div>
            </div>
          </section>

          <div className="flex flex-col">
            <RegisteredSetting setting="appearance.theme"
              id="theme-label"
              stacked
              control={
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
            <section aria-label="Accessibility" data-testid="appearance-accessibility-section" className="mt-4">
              <h3 className="mb-1 text-xs font-medium text-foreground">Accessibility</h3>
              <AppearanceAccessibilityRows />
            </section>
            <AppearanceTypographyRows />
            <AppearanceCodeMarkdownRows />
          <RegisteredSetting setting="appearance.colourLineCounts"
            control={<Switch aria-label="Colored sidebar diffs" checked={prefs.colourLineCounts} onCheckedChange={(colourLineCounts) => setPrefs({ colourLineCounts })} />}
          />

          <div className="flex flex-col divide-y divide-hairline border-b border-hairline">
            <div className="flex items-center justify-between gap-4 py-3.5">
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">Status bar</div>
                <p className="mt-0.5 text-xs text-muted-foreground">Show agent usage and resource meters along the bottom edge.</p>
              </div>
              <Switch aria-label="Appearance status bar" checked={status.settings.visible} onCheckedChange={(visible) => void setStatusSettings({ visible })} />
            </div>
            <div className="flex items-center justify-between gap-4 py-3.5">
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">Account bar in sidebar</div>
                <p className="mt-0.5 text-xs text-muted-foreground">Show account avatar, plan badge, and sign-in controls in the sidebar footer.</p>
              </div>
              <Switch
                aria-label="Sidebar account bar"
                checked={sidebarVisibility.showAccountFooter}
                onCheckedChange={(showAccountFooter) => setSidebarVisibilityOverrides({ showAccountFooter })}
              />
            </div>
            <div className="flex items-center justify-between gap-4 py-3.5">
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">All sidebar status marks</div>
                <p className="mt-0.5 text-xs text-muted-foreground">Show status icons on every sidebar row instead of subtle live indicators only.</p>
              </div>
              <Switch
                aria-label="Sidebar status marks"
                checked={sidebarVisibility.showStatusMarks}
                onCheckedChange={(showStatusMarks) => setSidebarVisibilityOverrides({ showStatusMarks })}
              />
            </div>
            <div className="flex items-center justify-between gap-4 py-3.5">
              <div className="min-w-0">
                <div className="text-sm font-medium text-foreground">Sidebar row extras</div>
                <p className="mt-0.5 text-xs text-muted-foreground">Show line diff counters, PR badges, and open-port indicators on sidebar rows.</p>
              </div>
              <Switch
                aria-label="Sidebar row extras"
                checked={sidebarVisibility.showRowExtras}
                onCheckedChange={(showRowExtras) => setSidebarVisibilityOverrides({ showRowExtras })}
              />
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2">
            <OpenSettingsFileButton />
            {onOpenSearch && (
              <Button type="button" variant="ghost" size="sm" className="rounded-full text-xs text-muted-foreground" onClick={onOpenSearch}>
                <Search className="size-3.5" aria-hidden /> Search settings ({bindingText("mod+f")})
              </Button>
            )}
          </div>
          </div>
        </div>
      </details>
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
            <Button size="sm" variant="outline" className="rounded-full" disabled={busy != null} onClick={() => void install()}>
              {busy === "install" ? <ProcessingMark size="icon" tone="current" decorative /> : null}
              Install Chromium
            </Button>
          ) : (
            <Button size="sm" variant="outline" className="rounded-full" disabled={busy != null} onClick={() => void refresh()}>
              {busy === "check" ? <ProcessingMark size="icon" tone="current" decorative /> : status?.browser ? <Check /> : <RefreshCw />}
              {status?.browser ? "Ready" : "Re-check"}
            </Button>
          )
        }
      />
      {error && <div className="px-4 py-2.5 text-xs text-destructive">{error}</div>}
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
    <div className="flex flex-col gap-6">
      {showIntroduction && <p className="text-xs leading-relaxed text-muted-foreground">{AGENTS_SUBTITLE}</p>}
      <AgentUpdatesSettings />
      <RegisteredSetting setting="agents.setup"><div>
        <AgentsPanel harnesses={store.harnesses} checkRun={checkRun} busy={busy} onRecheck={() => void recheck()} />
      </div></RegisteredSetting>
      <SettingsCardGroup title="Skills & Follow-ups">
        {onOpenSkills && (
          <RegisteredSetting setting="agents.skills"
            control={
              <Button size="sm" variant="outline" className="rounded-full" onClick={onOpenSkills}>
                Open skills <ExternalLink />
              </Button>
            }
          />
        )}
        <RegisteredSetting setting="agents.cliSkill">
          <div className="flex items-center justify-between gap-4 px-4 py-3.5">
            <div className="min-w-0">
              <div className="text-sm font-medium text-foreground">TerminalX agent skill</div>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                Install the terminalx-cli and computer-use discovery stubs for Claude Code and Codex. The CLI serves the complete version-matched guides.
              </p>
              {skillError && <div className="mt-1 text-xs text-destructive">{skillError}</div>}
            </div>
            <Button size="sm" variant="outline" className="shrink-0 rounded-full" disabled={skillBusy || skill?.installed} onClick={() => void installSkill()}>
              {skillBusy ? <ProcessingMark size="icon" tone="current" decorative /> : skill?.installed ? <Check /> : null}
              {skill?.installed ? "Installed" : "Install skill"}
            </Button>
          </div>
        </RegisteredSetting>
        <RegisteredSetting setting="agents.followUps" control={
          <span className={`${SETTINGS_PILL_SELECT_WRAPPER_CLASS} min-w-[12.5rem]`}>
            <select aria-label="Follow-ups while the agent works" value={prefs.followUps} onChange={e => setPrefs({ followUps: e.target.value as "now" | "hold" })} className={SETTINGS_PILL_SELECT_CLASS}>
              <option value="now">Send to the agent now</option>
              <option value="hold">Hold until the turn ends</option>
            </select>
            <ChevronsUpDown aria-hidden className="pointer-events-none absolute right-2.5 size-3.5 text-faint" />
          </span>
        } />
      </SettingsCardGroup>
      <div className="flex flex-col gap-3">
        <AgentFailoverSettings />
        <AgentIdleSettings />
        <CommandApprovalSettings />
        <ArchiveIdleSettings />
      </div>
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
    <div className="flex flex-col gap-6">
      <SettingsCardGroup title="Accounts">
        <RegisteredSetting setting="integrations.github">
          <div className="px-4 py-3.5">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-sm font-medium text-foreground">
                  <span>GitHub</span>
                  {githubIdentity?.login && (
                    <span className="inline-flex items-center gap-1 text-xs font-normal text-add">
                      <Check className="size-3" /> {githubIdentity.login}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                  {githubIdentity?.login
                    ? `Signed in as ${githubIdentity.login} via ${githubIdentity.source === "pat" ? "personal access token" : "GitHub CLI"}.`
                    : "Issues and pull requests go through the GitHub CLI or a personal access token."}
                </p>
              </div>
              <Button size="sm" variant="outline" className="shrink-0 rounded-full" onClick={() => setGithubManageOpen(true)}>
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
          <div className="px-4 py-0.5">
            <LinearAccountRow variant="connections" revision={revision} />
          </div>
        </RegisteredSetting>
        <RegisteredSetting setting="integrations.jira">
          <div className="px-4 py-0.5">
            <JiraAccountRow revision={revision} />
          </div>
        </RegisteredSetting>
        {gitlabOn && (
          <RegisteredSetting setting="integrations.gitlab">
            <div className="px-4 py-3.5">
              <div className="text-sm font-medium text-foreground">GitLab</div>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">Merge requests go through the GitLab CLI (glab). Sign in with <code className="font-mono">glab auth login</code> in a terminal.</p>
              <LocalGitLabConnection />
            </div>
          </RegisteredSetting>
        )}
      </SettingsCardGroup>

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
    <div className="flex flex-col gap-6 text-sm">
      <AboutUpdatesSection
        version={version}
        foldRollout
        afterUpdates={
          <>
            <SettingsCardGroup title="Version">
              <RegisteredSetting setting="about.version">
                <div className="flex items-center justify-between gap-4 px-4 py-3">
                  <div className="text-sm font-medium text-foreground">App version</div>
                  <span className="font-mono text-xs tabular-nums text-muted-foreground">{version || "…"}</span>
                </div>
              </RegisteredSetting>
            </SettingsCardGroup>

            <SettingsCardGroup title="Help & Diagnostics">
              <RegisteredSetting
                setting="about.supportReport"
                control={<Button variant="outline" size="sm" className="rounded-full" onClick={openSupportReport}>Prepare report</Button>}
              />
              <AboutHelpSection onOpenDiagnostics={() => setShowDiagnostics(true)} />
            </SettingsCardGroup>
          </>
        }
        advancedExtra={
          <>
            <SettingsCardGroup title="What's new">
              <RegisteredSetting setting="about.changelog"><Changelog /></RegisteredSetting>
            </SettingsCardGroup>
            <p className="text-xs text-faint">
              TerminalX · MIT licensed.{" "}
              <button
                type="button"
                className="inline-flex items-center gap-1 underline decoration-hairline-strong underline-offset-2 transition-colors hover:text-foreground"
                onClick={() => void openExternalWebUrl(repoFile("THIRD-PARTY-NOTICES.md"))}
              >
                Third-party notices <ExternalLink className="size-3" />
              </button>
            </p>
          </>
        }
      />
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
    <div className="flex flex-col gap-2 px-4 py-3.5">
      <div className="prose-chat text-xs">
        <Markdown text={(all ? RELEASES : RELEASES.slice(0, FIRST_SHOWN)).join("\n")} webLinksOnly remoteImages={false} />
      </div>
      {!all && earlier > 0 && (
        <Button variant="ghost" size="sm" className="self-start rounded-full" onClick={() => setAll(true)}>
          Show earlier releases ({earlier})
        </Button>
      )}
    </div>
  );
}
