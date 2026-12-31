import { openSupportReport } from "@/components/SupportReportDialog";
import { SettingsFileRow } from "./SettingsFile";
import { useSettingsFile } from "@/lib/settingsFile";
import { saveSidebarOrder, useSidebarOrder } from "@/lib/sidebarOrder";
import { SidebarOrderError } from "@/components/layout/SidebarSort";
import { RegisteredSetting } from "./settingsRegistry";
import { useEffect, useState, } from "react";
import { Check, ChevronRight, ExternalLink, } from "@/icons";
import { bindingText, useKeymap } from "@/lib/shortcuts";
import { isMac, profile, thisComputer } from "@/lib/platform";
import { getVersion } from "@tauri-apps/api/app";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { Button } from "@/components/ui/button";
import { Segmented, Switch } from "@/components/ui/controls";
import { LocalGitHubConnection, LocalGitLabConnection } from "@/components/changes/GitRecovery";
import { AgentsPanel } from "./AgentsPanel";
import { AgentUpdatesSettings } from "./AgentUpdatesSettings";
import { Markdown } from "@/components/chat/Markdown";
import { cn } from "@/lib/cn";
import { THEMES, hasLightMode, setMode, setTheme, useTheme, type Mode, type ThemeId } from "@/lib/theme";
import { UI_FONTS, setUiFont, useUiFont, type UiFontId } from "@/lib/uiFont";
import { setPrefs, usePrefs, } from "@/lib/prefs";
import { repoFile } from "@/lib/repo";
import { refreshHarnesses, useSessionStore } from "@/lib/sessions";
import { api, errorMessage, gh, USAGE_REFRESH_MINUTES, type AccountGithubIdentity, type CliToolStatus, type SkillInstallStatus } from "@/lib/api";
import { GitHubSignInSheet } from "./GitHubSignInSheet";
import { LinearAccountRow } from "./LinearManageDialog";
import { JiraAccountRow } from "./JiraAccountRow";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { PortForwardingSettings } from "./PortForwardingSettings";
import changelog from "../../../CHANGELOG.md?raw";
import { setStatusSettings, useStatus } from "@/lib/status";
import { setSidebarVisibilityOverrides, useResolvedSidebarVisibility } from "@/components/layout/ProjectRail";
import { useAccount } from "@/lib/account";
import { AgentFailoverSettings } from "./AgentFailoverSettings";
import { AgentIdleSettings } from "./AgentIdleSettings";
import { LocalRuntimeSettings } from "./LocalRuntimeSettings";
import { LayeredConfiguration } from "./LayeredConfiguration";
import { openStartupDiagnostics } from "@/lib/startupDiagnostics";
import { openQuickSetup } from "@/lib/quickSetup";
import { CopyAgentConfigsRow } from "./AgentConfigsDialog";
import { AppearanceAccentRow } from "./AppearanceAccentRow";
import { AppearanceAccessibilityRows } from "./AppearanceAccessibilityRows";
import { AppZoomRow, AppearanceTypographyRows } from "./AppearanceTypographyRows";
import { AppearanceCodeMarkdownRows } from "./AppearanceCodeMarkdownRows";
import { RecoveryIncidentSettings } from "./RecoveryIncidentSettings";
import { AboutHelpSection, AboutUpdatesSection } from "./AboutUpdateSection";
import { LocalDiagnosticsPage } from "./LocalDiagnosticsPage";
import { KeepAwakeAgentsRow } from "./SystemPowerSettings";
import {
  SettingsCardGroup,
  SettingsCardRow,
  SettingsFold,
  SettingsLinkRow,
  SettingsSelect,
} from "./SettingsCard";

export const AGENTS_SUBTITLE = `The agents TerminalX runs on ${thisComputer}. Each has its own sign-in; TerminalX needs none of its own for them.`;

/** What the app does on this computer: quitting, sleeping, its command line, and the file its settings live in. */
export function GeneralTab() {
  const prefs = usePrefs();
  const problem = useSettingsFile().file?.problem;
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
      <SettingsCardGroup title={`On ${thisComputer}`}>
        <LocalRuntimeSettings />
        {isMac && <KeepAwakeAgentsRow />}
        <RegisteredSetting setting="general.commandLine"
          description={cli?.installed ? `terminalx and tnx work in any terminal. They are in ${cli.directory}.` : undefined}
          control={cli?.installed
            ? <InstalledWord />
            : <Button size="sm" variant="outline" busy={cliBusy} onClick={() => void installCli()}>Install</Button>}
        />
        {cliError && <p role="alert" className="px-4 py-2.5 text-body text-destructive">{cliError}</p>}
        <RegisteredSetting
          setting="general.quickSetup"
          control={
            <Button variant="outline" size="sm" data-testid="settings-open-quick-setup" onClick={openQuickSetup}>
              {prefs.onboardingStatus === "completed" ? "Run again" : "Start"}
            </Button>
          }
        />
      </SettingsCardGroup>

      <SettingsFold title="Settings file" note={problem ? `Has an error${problem.line != null ? ` on line ${problem.line}` : ""}` : "Edit settings as text, and see which file decides a branch’s name"}>
        <SettingsCardGroup ariaLabel="Settings file">
          <SettingsFileRow />
          <LayeredConfiguration />
        </SettingsCardGroup>
      </SettingsFold>
    </div>
  );
}

/** Something that is in place already: a word, not a button that cannot be pressed. */
function InstalledWord() {
  return <span className="inline-flex items-center gap-1.5 text-support text-muted-foreground"><Check aria-hidden className="size-3.5" />Installed</span>;
}

const SIDEBAR_LINES = ["80%", "64%", "72%", "56%", "68%"];

/**
 * The window in miniature, drawn in a theme's own colours (design 17.07): a
 * sidebar with the traffic lights and five rows, then the chat with a
 * message, two lines of reply, an accent button beside a plain one, and the
 * composer. The tokens are that theme's, scoped by `data-theme` and
 * `data-mode`, so a palette change redraws its card with no second list.
 */
function ThemePreview({ theme, mode, accent }: { theme: ThemeId; mode: "light" | "dark"; /** The accent chosen for every theme; "default" leaves each its own. */ accent: string }) {
  const edge = "1px solid var(--border)";
  const card = { background: "var(--surface-card)", border: edge };
  return (
    <span
      aria-hidden
      data-theme={theme}
      data-mode={mode}
      data-accent={accent === "default" ? undefined : accent}
      data-theme-preview
      className="flex h-20 min-w-0 overflow-hidden rounded-lg"
      style={{ background: "var(--surface-page)", border: edge }}
    >
      <span className="grid w-9 shrink-0 content-start gap-1.5 p-1.5" style={{ borderRight: edge }}>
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
          <span data-theme-accent className="h-2.5 w-[30px] rounded" style={{ background: "var(--primary)" }} />
          <span className="h-2.5 w-6 rounded" style={card} />
        </span>
        <span className="mt-1 h-6 rounded" style={card} />
      </span>
    </span>
  );
}

/** How the app looks. What most people change is open; the rest is in folds named after what is in them. */
export function AppearanceTab() {
  const { theme, mode, resolvedMode, accent } = useTheme();
  const prefs = usePrefs();
  const status = useStatus();
  const order = useSidebarOrder();
  const sidebar = useResolvedSidebarVisibility();
  const light = hasLightMode(theme);
  const toggleKeys = useKeymap()["app.toggleMode"][0];
  const uiFont = useUiFont();
  const bar = status.settings;

  return (
    <div className="flex flex-col gap-6" data-testid="appearance-tab">
      <SettingsCardGroup title="Theme">
        <RegisteredSetting setting="appearance.mode"
          description={light ? <>
            System follows {profile.osName}.{toggleKeys && <> <span>{bindingText(toggleKeys)} switches light and dark</span>.</>}
          </> : "This theme is dark only. Choose another one to use it in light."}
          disabled={!light}
          control={<Segmented<Mode> aria-label="Mode" disabled={!light} value={light ? mode : "dark"} onChange={setMode} options={MODES} />}
        />
        <RegisteredSetting setting="appearance.theme"
          id="theme-label"
          stacked
          control={
            <div role="radiogroup" aria-labelledby="theme-label" className="-m-1.5 grid grid-cols-2 gap-1 @min-[480px]/settings:grid-cols-4">
              {THEMES.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="radio"
                  aria-checked={theme === t.id}
                  data-theme-card={t.id}
                  onClick={() => setTheme(t.id as ThemeId)}
                  className={cn(
                    "tx-pressable grid min-w-0 gap-1.5 rounded-xl border p-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/40",
                    theme === t.id ? "border-ring" : "border-transparent hover:border-hairline-strong",
                  )}
                >
                  <ThemePreview accent={accent} theme={t.id} mode={hasLightMode(t.id) ? resolvedMode : "dark"} />
                  <span className="truncate px-0.5 text-body font-medium leading-4">{t.name}</span>
                  <span className="-mt-1 truncate px-0.5 text-support leading-4 text-muted-foreground" title={t.caption}>{t.caption}</span>
                </button>
              ))}
            </div>
          }
        />
        <AppearanceAccentRow />
      </SettingsCardGroup>

      <SettingsCardGroup title="Text">
        <RegisteredSetting setting="general.textSize"
          control={<Segmented aria-label="Text size" value={prefs.fontScale} onChange={(fontScale) => setPrefs({ fontScale })}
            options={[{ value: "sm", label: "Small" }, { value: "md", label: "Default" }, { value: "lg", label: "Large" }]} />}
        />
        <AppZoomRow />
        <RegisteredSetting setting="appearance.interfaceFont"
          control={<SettingsSelect aria-label="App font" value={uiFont} onChange={(event) => setUiFont(event.target.value as UiFontId)}>
            {UI_FONTS.map((font) => <option key={font.id} value={font.id}>{font.label}</option>)}
          </SettingsSelect>}
        />
      </SettingsCardGroup>

      <SettingsCardGroup title="Status bar">
        <RegisteredSetting setting="general.statusBar"
          control={<Switch aria-label="Status bar" checked={bar.visible} onCheckedChange={(visible) => void setStatusSettings({ visible })} />}
        />
        <RegisteredSetting setting="general.usage"
          disabled={!bar.visible}
          control={<Switch checked={bar.usage} disabled={!bar.visible} onCheckedChange={(usage) => void setStatusSettings({ usage })} />}
        />
        <RegisteredSetting setting="general.resources"
          disabled={!bar.visible}
          control={<Switch checked={bar.resources} disabled={!bar.visible} onCheckedChange={(resources) => void setStatusSettings({ resources })} />}
        />
        <RegisteredSetting setting="general.usageDisplay"
          disabled={!bar.visible || !bar.usage}
          control={<Segmented aria-label="Show usage as" disabled={!bar.visible || !bar.usage} value={bar.percent} onChange={(percent) => void setStatusSettings({ percent })}
            options={[{ value: "used", label: "Used" }, { value: "remaining", label: "Left" }]} />}
        />
        <RegisteredSetting setting="general.usageRefresh"
          disabled={!bar.visible || !bar.usage}
          control={<Segmented aria-label="Refresh usage every" disabled={!bar.visible || !bar.usage} value={String(bar.usageRefreshMinutes)}
            onChange={(minutes) => void setStatusSettings({ usageRefreshMinutes: Number(minutes) })}
            options={USAGE_REFRESH_MINUTES.map((minutes) => ({ value: String(minutes), label: minutes === 0 ? "Off" : `${minutes} min` }))} />}
        />
      </SettingsCardGroup>

      <div className="flex flex-col gap-3">
        <SettingsFold title="Sidebar" note="Order, icons and what each row shows" data-testid="appearance-sidebar">
          <SettingsCardGroup ariaLabel="Sidebar">
            <RegisteredSetting setting="general.customOrder"
              control={<Switch aria-label="Arrange the sidebar by hand" checked={order.custom} disabled={!order.loaded || order.pending} onCheckedChange={(custom) => void saveSidebarOrder({ custom })} />}
            />
            <SidebarOrderError />
            <RegisteredSetting setting="general.sidebarProviderIcons"
              control={<Switch aria-label="Agent icons in the sidebar" checked={prefs.sidebarProviderIcons} onCheckedChange={(sidebarProviderIcons) => setPrefs({ sidebarProviderIcons })} />}
            />
            <RegisteredSetting setting="appearance.statusMarks"
              control={<Switch aria-label="A status mark on every row" checked={sidebar.showStatusMarks} onCheckedChange={(showStatusMarks) => setSidebarVisibilityOverrides({ showStatusMarks })} />}
            />
            <RegisteredSetting setting="appearance.rowExtras"
              control={<Switch aria-label="Changes, pull requests and ports on rows" checked={sidebar.showRowExtras} onCheckedChange={(showRowExtras) => setSidebarVisibilityOverrides({ showRowExtras })} />}
            />
            <RegisteredSetting setting="appearance.colourLineCounts"
              control={<Switch aria-label="Coloured line counts" checked={prefs.colourLineCounts} onCheckedChange={(colourLineCounts) => setPrefs({ colourLineCounts })} />}
            />
            <RegisteredSetting setting="appearance.accountBar"
              control={<Switch aria-label="Account in the sidebar" checked={sidebar.showAccountFooter} onCheckedChange={(showAccountFooter) => setSidebarVisibilityOverrides({ showAccountFooter })} />}
            />
          </SettingsCardGroup>
        </SettingsFold>
        <SettingsFold title="Easier to see and hear" note="Contrast, colour vision, screen reader" data-testid="appearance-accessibility">
          <SettingsCardGroup ariaLabel="Easier to see and hear"><AppearanceAccessibilityRows /></SettingsCardGroup>
        </SettingsFold>
        <SettingsFold title="Code and terminals" note="Fonts, code colours, Markdown files" data-testid="appearance-code">
          <SettingsCardGroup ariaLabel="Code and terminals">
            <AppearanceTypographyRows />
            <AppearanceCodeMarkdownRows />
          </SettingsCardGroup>
        </SettingsFold>
      </div>
    </div>
  );
}

const MODES: { value: Mode; label: string }[] = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

/** The agents themselves first, each a line that opens; then what happens while they work, and what they know. */
export function AgentsTab({ onOpenSkills, row, rowAgent, openRequest = 0, showIntroduction = true }: { onOpenSkills?: () => void; row?: string | null; rowAgent?: string | null; openRequest?: number; showIntroduction?: boolean }) {
  const store = useSessionStore();
  const [busy, setBusy] = useState(false);
  const [checkRun, setCheckRun] = useState(0);
  const [recheckError, setRecheckError] = useState<string | null>(null);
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
    setRecheckError(null);
    try {
      await refreshHarnesses();
      setCheckRun((run) => run + 1);
    } catch {
      setRecheckError("Couldn’t check your agents again. What you see is from the last check. Try once more.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col gap-6">
      {showIntroduction && <p className="text-support leading-relaxed text-muted-foreground">{AGENTS_SUBTITLE}</p>}
      <AgentUpdatesSettings />
      <RegisteredSetting setting="agents.setup"><div>
        <AgentsPanel harnesses={store.harnesses} checkRun={checkRun} busy={busy} onRecheck={() => void recheck()} row={row} rowAgent={rowAgent} openRequest={openRequest} />
        {recheckError && <p role="alert" className="mt-2 text-body text-destructive">{recheckError}</p>}
      </div></RegisteredSetting>
      <SettingsCardGroup title="When agents wait or run out">
        <AgentIdleSettings />
        <AgentFailoverSettings />
      </SettingsCardGroup>
      <SettingsCardGroup title="What agents know">
        {onOpenSkills && (
          <RegisteredSetting setting="agents.skills"
            control={<Button size="sm" variant="ghost" onClick={onOpenSkills}>Open skills<ChevronRight aria-hidden /></Button>}
          />
        )}
        <RegisteredSetting setting="agents.cliSkill">
          <SettingsCardRow
            label="TerminalX skill for agents"
            description="Teaches Claude Code and Codex to use the terminalx command and your apps."
            control={skill?.installed
              ? <InstalledWord />
              : <Button size="sm" variant="outline" busy={skillBusy} onClick={() => void installSkill()}>Install skill</Button>}
          >
            {skillError && <p role="alert" className="text-body text-destructive">{skillError}</p>}
          </SettingsCardRow>
        </RegisteredSetting>
        <CopyAgentConfigsRow />
      </SettingsCardGroup>
    </div>
  );
}

/** Connections: GitHub, Linear OAuth/API key (PRO-161, PRO-260), Jira, GitLab, and cloud port forwarding (PRO-189). Their one home. */
export function IntegrationsTab() {
  const { revision } = useSettingsFile();
  const account = useAccount().status;
  const activeOrgId = account.state === "signed-in" ? account.identity?.organizationId ?? null : null;
  const [githubIdentity, setGithubIdentity] = useState<AccountGithubIdentity | null>(null);
  const [githubManageOpen, setGithubManageOpen] = useState(false);
  const gitlabOn = useExperimentalSettings()?.gitlab === true;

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
      <SettingsCardGroup title="Services">
        <RegisteredSetting setting="integrations.github">
          <div className="px-4 py-3.5" data-testid="account-github-row">
            <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
              <div className="min-w-0 flex-1 basis-56">
                <div className="text-body font-medium text-foreground">GitHub</div>
                <p className="mt-0.5 text-support leading-relaxed text-muted-foreground">
                  {githubIdentity?.login
                    ? `Signed in as ${githubIdentity.login}, with ${githubIdentity.source === "pat" ? "a personal access token" : "the GitHub CLI"}.`
                    : "Pull requests, pushes and issues. Signs in with the GitHub CLI or a personal access token."}
                </p>
              </div>
              <Button size="sm" variant="outline" className="shrink-0" onClick={() => setGithubManageOpen(true)}>
                {githubIdentity?.login ? "Manage" : "Connect"}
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
          <div className="px-4 py-0.5"><LinearAccountRow variant="connections" revision={revision} /></div>
        </RegisteredSetting>
        <RegisteredSetting setting="integrations.jira">
          <div className="px-4 py-0.5"><JiraAccountRow revision={revision} /></div>
        </RegisteredSetting>
        {gitlabOn && (
          <RegisteredSetting setting="integrations.gitlab">
            <div className="px-4 py-3.5">
              <div className="text-body font-medium text-foreground">GitLab</div>
              <p className="mt-0.5 text-support leading-relaxed text-muted-foreground">Merge requests go through the GitLab CLI. Sign in with <code className="font-mono">glab auth login</code> in a terminal.</p>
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
  // While drawing, not after: a link to a row of this page looks for the row at once, and would find Diagnostics still there.
  const [followed, setFollowed] = useState(row);
  if (row !== followed) {
    setFollowed(row);
    if (row) setShowDiagnostics(row === "about.diagnostics");
  }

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
    <div className="flex flex-col gap-6 text-body">
      <AboutUpdatesSection
        version={version}
        foldRollout
        afterUpdates={
          <>
            <SettingsCardGroup title="Help">
              <AboutHelpSection />
              <RegisteredSetting
                setting="about.supportReport"
                control={<Button variant="outline" size="sm" onClick={openSupportReport}>Prepare report</Button>}
              />
            </SettingsCardGroup>
            <SettingsFold title="What’s new" note="Changes in each version">
              <RegisteredSetting setting="about.changelog"><div><Changelog /></div></RegisteredSetting>
            </SettingsFold>
            <SettingsFold title="When something is wrong" note="Health checks, slow starts, a log of false warnings">
              <SettingsCardGroup ariaLabel="When something is wrong">
                <SettingsLinkRow label="Diagnostics" description="Versions, health checks and recent errors, to look at or to export." action="Open diagnostics" onOpen={() => setShowDiagnostics(true)} />
                <RegisteredSetting setting="general.startupDiagnostics" control={<Button variant="ghost" size="sm" onClick={openStartupDiagnostics}>Look into it<ChevronRight aria-hidden /></Button>} />
                <RecoveryIncidentSettings />
              </SettingsCardGroup>
            </SettingsFold>
          </>
        }
      />
      <p className="text-support text-muted-foreground">
        TerminalX · MIT licensed.{" "}
        <button
          type="button"
          className="inline-flex items-center gap-1 underline decoration-hairline-strong underline-offset-2 transition-colors hover:text-foreground"
          onClick={() => void openExternalWebUrl(repoFile("THIRD-PARTY-NOTICES.md"))}
        >
          Third-party notices <ExternalLink className="size-3" />
        </button>
      </p>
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
      <div className="prose-chat text-body">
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
