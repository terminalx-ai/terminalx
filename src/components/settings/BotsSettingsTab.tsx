import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  CheckCircle2,
  ExternalLink,
  Plus,
  Upload,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { setBotsSidebarSkipped } from "@/components/bots/BotsSidebarSection";
import { NewBotModal } from "@/components/bots/NewBotModal";
import { BotMascotAvatar } from "@/components/bots/BotMascotAvatar";
import { BotDetailSettings } from "./BotDetailSettings";
import { SettingsCardGroup, SettingsCardRow } from "./SettingsCard";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { Row, Rows, Section, StateWord } from "@/components/ui/page";
import { errorMessage, experimental, gh, issues, type AccountGithubIdentity, type GitHubConnectionStatus, type LinearStatus } from "@/lib/api";
import { useChatApps } from "@/lib/botChatApps";
import { useBotStore } from "@/lib/bots";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { googlePluginAuth, type GoogleOAuthConfig, type GooglePluginAccount } from "@/lib/googlePluginAuth";
import { writePluginFiles } from "@/lib/pluginFiles";
import { thisComputer } from "@/lib/platform";
import { openBotInspector, showBotRoleMemory } from "@/lib/botsPage";
import { openSettingRow } from "@/lib/settingsLinks";
import { openBot, useSessionStore } from "@/lib/sessions";

const CLEANUP_STORAGE_KEY = "terminalx.bots.deleteFinishedWorkspaces.v1";
const COMPOSIO_STORAGE_KEY = "terminalx.bots.composioKey.v1";
const GOOGLE_CONSOLE_CREDENTIALS_URL = "https://console.cloud.google.com/apis/credentials";
const GOOGLE_BOT_SCOPES = [
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/calendar",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/presentations",
] as const;
const GOOGLE_WORKSPACE_PLUGINS = [
  "google-docs",
  "google-sheets",
  "google-slides",
  "google-drive",
  "google-calendar",
  "gmail",
] as const;

/** Parse a Google Cloud OAuth Desktop JSON file (`installed`, `web`, or flat `{ client_id, client_secret }`). */
function parseGoogleCredentialsJson(raw: string): { clientId: string; clientSecret: string | null } | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const root =
      (parsed.installed && typeof parsed.installed === "object" ? parsed.installed : null) ??
      (parsed.web && typeof parsed.web === "object" ? parsed.web : null) ??
      parsed;
    const obj = root as Record<string, unknown>;
    const clientId = typeof obj.client_id === "string"
      ? obj.client_id.trim()
      : typeof obj.clientId === "string"
        ? obj.clientId.trim()
        : "";
    if (!clientId) return null;
    const rawSecret = typeof obj.client_secret === "string"
      ? obj.client_secret.trim()
      : typeof obj.clientSecret === "string"
        ? obj.clientSecret.trim()
        : "";
    return { clientId, clientSecret: rawSecret || null };
  } catch {
    return null;
  }
}

function readBool(key: string, fallback: boolean): boolean {
  try {
    if (typeof window === "undefined" || !window.localStorage) return fallback;
    const raw = window.localStorage.getItem(key);
    return raw === null ? fallback : raw === "true";
  } catch {
    return fallback;
  }
}

function readString(key: string): string {
  try {
    if (typeof window === "undefined" || !window.localStorage) return "";
    return window.localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

/**
 * Settings → Bots: whether bots are on, the bots here (each opens its own settings), the accounts every one of them
 * uses, and what is cleaned up after them. What belongs to one bot is on that bot.
 */
export function BotsSettingsTab({
  selectedBotId: controlledBotId,
  onSelectBot,
  onOpenBot,
  onOpenRoleMemory,
  onOpenSetup,
  onManageHosts,
  onManageProjects,
  onOpenMcp,
}: {
  selectedBotId?: string | null;
  onSelectBot?: (botId: string | null) => void;
  onOpenBot?: (botId: string) => void;
  onOpenRoleMemory?: (botId: string) => void;
  onOpenSetup?: (botId: string) => void;
  onManageHosts?: () => void;
  onManageProjects?: (projectPath?: string | null) => void;
  onOpenMcp?: () => void;
}) {
  const experimentalSettings = useExperimentalSettings();
  const botStore = useBotStore();
  const sessions = useSessionStore();
  const [internalBotId, setInternalBotId] = useState<string | null>(null);
  const selectedBotId = controlledBotId !== undefined ? controlledBotId : internalBotId;
  const setSelectedBotId = (id: string | null) => {
    if (onSelectBot) onSelectBot(id);
    else setInternalBotId(id);
  };
  const selectedBot = selectedBotId ? botStore.bots.find((b) => b.id === selectedBotId) ?? null : null;
  const firstBot = botStore.bots[0] ?? null;
  const chatApps = useChatApps(firstBot?.id ?? null);

  const [botsEnabled, setBotsEnabled] = useState<boolean>(experimentalSettings?.bots === true);
  const [togglingBots, setTogglingBots] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [deleteFinishedWorkspaces, setDeleteFinishedWorkspaces] = useState<boolean>(() =>
    readBool(CLEANUP_STORAGE_KEY, true),
  );
  const [newBotOpen, setNewBotOpen] = useState(false);
  const [composioInput, setComposioInput] = useState("");
  const [composioSaved, setComposioSaved] = useState<boolean>(() => Boolean(readString(COMPOSIO_STORAGE_KEY)));

  // Native Google OAuth state (backed by google_plugin_oauth.rs + OS Keychain)
  const [googleAccounts, setGoogleAccounts] = useState<GooglePluginAccount[]>([]);
  const [googleConfig, setGoogleConfig] = useState<GoogleOAuthConfig | null>(null);
  const [googleSetupOpen, setGoogleSetupOpen] = useState(false);
  const [googleClientIdInput, setGoogleClientIdInput] = useState("");
  const [googleClientSecretInput, setGoogleClientSecretInput] = useState("");
  const [googleBusy, setGoogleBusy] = useState(false);
  const [googleError, setGoogleError] = useState<string | null>(null);
  const [googleNotice, setGoogleNotice] = useState<string | null>(null);
  const googleFileInputRef = useRef<HTMLInputElement>(null);

  // Real Linear & GitHub connection state
  const [linearStatus, setLinearStatus] = useState<LinearStatus | null>(null);
  const [linearBusy, setLinearBusy] = useState(false);
  const [linearKeyOpen, setLinearKeyOpen] = useState(false);
  const [linearKeyInput, setLinearKeyInput] = useState("");
  const [linearError, setLinearError] = useState<string | null>(null);

  const [githubStatus, setGithubStatus] = useState<GitHubConnectionStatus | null>(null);
  const [githubIdentity, setGithubIdentity] = useState<AccountGithubIdentity | null>(null);
  const [githubBusy, setGithubBusy] = useState(false);
  const [githubPatOpen, setGithubPatOpen] = useState(false);
  const [githubPatInput, setGithubPatInput] = useState("");
  const [githubError, setGithubError] = useState<string | null>(null);

  useEffect(() => {
    if (experimentalSettings) setBotsEnabled(experimentalSettings.bots === true);
  }, [experimentalSettings]);

  const refreshIntegrations = async () => {
    const [linRes, ghConnRes, ghIdRes] = await Promise.allSettled([
      issues.linearStatus(),
      gh.connectionStatus(),
      gh.accountIdentity(),
    ]);
    if (linRes.status === "fulfilled" && linRes.value) setLinearStatus(linRes.value);
    if (ghConnRes.status === "fulfilled" && ghConnRes.value) setGithubStatus(ghConnRes.value);
    if (ghIdRes.status === "fulfilled" && ghIdRes.value) setGithubIdentity(ghIdRes.value);
  };

  useEffect(() => {
    let live = true;
    Promise.allSettled([
      googlePluginAuth.list(),
      googlePluginAuth.getOAuthConfig(),
      issues.linearStatus(),
      gh.connectionStatus(),
      gh.accountIdentity(),
    ]).then(([acctRes, cfgRes, linRes, ghConnRes, ghIdRes]) => {
      if (!live) return;
      if (acctRes.status === "fulfilled" && Array.isArray(acctRes.value)) {
        setGoogleAccounts(acctRes.value);
      }
      if (cfgRes.status === "fulfilled" && cfgRes.value) {
        setGoogleConfig(cfgRes.value);
      }
      if (linRes.status === "fulfilled" && linRes.value) {
        setLinearStatus(linRes.value);
      }
      if (ghConnRes.status === "fulfilled" && ghConnRes.value) {
        setGithubStatus(ghConnRes.value);
      }
      if (ghIdRes.status === "fulfilled" && ghIdRes.value) {
        setGithubIdentity(ghIdRes.value);
      }
    });
    return () => { live = false; };
  }, []);

  const handleConnectLinearOAuth = async () => {
    setLinearBusy(true);
    setLinearError(null);
    try {
      const next = await issues.linearOAuthStart();
      setLinearStatus(next);
      if (next.lastError) setLinearError(next.lastError);
    } catch (cause) {
      setLinearError(errorMessage(cause));
    } finally {
      setLinearBusy(false);
    }
  };

  const handleSaveLinearKey = async () => {
    const key = linearKeyInput.trim();
    if (!key) return;
    setLinearBusy(true);
    setLinearError(null);
    try {
      const next = await issues.linearSetApiKey(key);
      setLinearStatus(next);
      setLinearKeyInput("");
      setLinearKeyOpen(false);
    } catch (cause) {
      setLinearError(errorMessage(cause));
    } finally {
      setLinearBusy(false);
    }
  };

  const handleDisconnectLinear = async () => {
    setLinearBusy(true);
    setLinearError(null);
    try {
      const next = await issues.linearOAuthDisconnect(true);
      setLinearStatus(next);
    } catch (cause) {
      setLinearError(errorMessage(cause));
    } finally {
      setLinearBusy(false);
    }
  };

  const handleSaveGithubPat = async () => {
    const token = githubPatInput.trim();
    if (!token) return;
    setGithubBusy(true);
    setGithubError(null);
    try {
      await gh.patSet(token);
      setGithubPatInput("");
      setGithubPatOpen(false);
      await refreshIntegrations();
    } catch (cause) {
      setGithubError(errorMessage(cause));
    } finally {
      setGithubBusy(false);
    }
  };

  const handleRemoveGithubPat = async () => {
    setGithubBusy(true);
    setGithubError(null);
    try {
      await gh.patRemove();
      await refreshIntegrations();
    } catch (cause) {
      setGithubError(errorMessage(cause));
    } finally {
      setGithubBusy(false);
    }
  };

  const runGoogleSignIn = async () => {
    setGoogleBusy(true);
    setGoogleError(null);
    setGoogleNotice(null);
    try {
      const updated = await googlePluginAuth.signIn(GOOGLE_BOT_SCOPES);
      setGoogleAccounts(Array.isArray(updated) ? updated : []);
      setGoogleSetupOpen(false);
      setGoogleNotice("Google account connected.");
      void writePluginFiles("google", () => googlePluginAuth.syncRuntime(GOOGLE_WORKSPACE_PLUGINS));
    } catch (cause) {
      setGoogleError(errorMessage(cause));
    } finally {
      setGoogleBusy(false);
    }
  };

  const handleSetUpGoogle = async () => {
    setGoogleError(null);
    setGoogleNotice(null);
    if (googleConfig?.configured) {
      await runGoogleSignIn();
      return;
    }
    // Check live config in case env/custom credentials were just added.
    try {
      const cfg = await googlePluginAuth.getOAuthConfig();
      setGoogleConfig(cfg);
      if (cfg?.configured) {
        await runGoogleSignIn();
        return;
      }
    } catch {
      // Fall through to inline OAuth setup form.
    }
    setGoogleSetupOpen(true);
  };

  const handleSaveGoogleClientAndSignIn = async () => {
    const clientId = googleClientIdInput.trim();
    const clientSecret = googleClientSecretInput.trim() || null;
    if (!clientId) {
      setGoogleError("Paste a Google OAuth Client ID (Desktop app) or import a JSON setup file.");
      return;
    }
    setGoogleBusy(true);
    setGoogleError(null);
    setGoogleNotice(null);
    try {
      const cfg = await googlePluginAuth.saveOAuthConfig(clientId, clientSecret);
      setGoogleConfig(cfg);
      setGoogleClientIdInput("");
      setGoogleClientSecretInput("");
      const updated = await googlePluginAuth.signIn(GOOGLE_BOT_SCOPES);
      setGoogleAccounts(Array.isArray(updated) ? updated : []);
      setGoogleSetupOpen(false);
      setGoogleNotice("Google account connected.");
      void writePluginFiles("google", () => googlePluginAuth.syncRuntime(GOOGLE_WORKSPACE_PLUGINS));
    } catch (cause) {
      setGoogleError(errorMessage(cause));
    } finally {
      setGoogleBusy(false);
    }
  };

  const handleImportGoogleFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setGoogleError(null);
    setGoogleNotice(null);
    try {
      const text = await file.text();
      const parsed = parseGoogleCredentialsJson(text);
      if (!parsed) {
        setGoogleError("That file doesn't look like a Google OAuth credentials JSON (missing client_id).");
        return;
      }
      setGoogleBusy(true);
      const cfg = await googlePluginAuth.saveOAuthConfig(parsed.clientId, parsed.clientSecret);
      setGoogleConfig(cfg);
      const updated = await googlePluginAuth.signIn(GOOGLE_BOT_SCOPES);
      setGoogleAccounts(Array.isArray(updated) ? updated : []);
      setGoogleSetupOpen(false);
      setGoogleNotice("Imported Google setup file and signed in.");
      void writePluginFiles("google", () => googlePluginAuth.syncRuntime(GOOGLE_WORKSPACE_PLUGINS));
    } catch (cause) {
      setGoogleError(errorMessage(cause));
    } finally {
      setGoogleBusy(false);
    }
  };

  const handleDisconnectGoogle = async (email: string) => {
    setGoogleBusy(true);
    setGoogleError(null);
    setGoogleNotice(null);
    try {
      const updated = await googlePluginAuth.signOut(email);
      setGoogleAccounts(Array.isArray(updated) ? updated : []);
      setGoogleNotice(`Disconnected ${email}.`);
    } catch (cause) {
      setGoogleError(errorMessage(cause));
    } finally {
      setGoogleBusy(false);
    }
  };

  const handleToggleBots = async (next: boolean) => {
    setTogglingBots(true);
    setToggleError(null);
    setBotsEnabled(next);
    try {
      const saved = await experimental.setBots(next);
      setBotsEnabled(saved?.bots === true);
      if (saved?.bots === true) setBotsSidebarSkipped(false);
    } catch (cause) {
      setBotsEnabled(!next);
      setToggleError(errorMessage(cause));
    } finally {
      setTogglingBots(false);
    }
  };

  const handleToggleCleanup = (next: boolean) => {
    setDeleteFinishedWorkspaces(next);
    try {
      window.localStorage?.setItem(CLEANUP_STORAGE_KEY, String(next));
    } catch {
      // Ignore storage errors.
    }
  };

  const handleSaveComposioKey = () => {
    const trimmed = composioInput.trim();
    if (!trimmed) return;
    try {
      window.localStorage?.setItem(COMPOSIO_STORAGE_KEY, trimmed);
      setComposioSaved(true);
      setComposioInput("");
    } catch {
      // Ignore storage errors.
    }
  };

  const harnessNames = useMemo(
    () => new Map(sessions.harnesses.map((h) => [h.id, h.name])),
    [sessions.harnesses],
  );

  const slackService = useMemo(
    () => (chatApps?.services ?? []).find((service) => service.service === "slack") ?? null,
    [chatApps],
  );
  const telegramService = useMemo(
    () => (chatApps?.services ?? []).find((service) => service.service === "telegram") ?? null,
    [chatApps],
  );
  const slackStatus = slackService?.connected
    ? slackService.account?.name || `${slackService.links.length} workspace${slackService.links.length === 1 ? "" : "s"} connected`
    : "No Slack workspaces yet";
  const telegramStatus = telegramService?.connected
    ? telegramService.account?.name || "Connected on Telegram"
    : "No bots on Telegram yet";

  const openSelectedBot = (botId: string) => {
    if (onOpenBot) onOpenBot(botId);
    else openBot(botId);
  };

  const githubConnected = githubStatus?.state === "connected" || Boolean(githubIdentity?.login);

  if (selectedBot) {
    return (
      <BotDetailSettings
        bot={selectedBot}
        onBack={() => setSelectedBotId(null)}
        onOpenChat={openSelectedBot}
        onOpenRoleMemory={(id) => (onOpenRoleMemory ? onOpenRoleMemory(id) : showBotRoleMemory(id))}
        onOpenSetup={(id) => (onOpenSetup ? onOpenSetup(id) : openBotInspector(id, "setup"))}
        onManageHosts={onManageHosts}
        onOpenMcp={onOpenMcp}
      />
    );
  }

  return (
    <div className="flex flex-col gap-7 pb-6" data-testid="bots-settings-tab">
      <SettingsCardGroup ariaLabel="Bots on this computer">
        <SettingsCardRow
          label="Use bots"
          description={<>Shows bots on this computer, including bots on your servers, and lets this computer&apos;s bots take messages and run automations. Turning this off hides them; their folders, memory and chats stay where they are.</>}
          control={<Switch aria-label="Use bots" checked={botsEnabled} disabled={togglingBots} onCheckedChange={(on) => void handleToggleBots(on)} data-testid="bots-settings-enable-switch" />}
        >
          {toggleError && <p role="alert" className="text-body text-destructive">{toggleError}</p>}
        </SettingsCardRow>
      </SettingsCardGroup>

      <Section
        title="Your bots"
        actions={<Button variant="ghost" size="sm" disabled={!botsEnabled} onClick={() => setNewBotOpen(true)} data-testid="bots-settings-new-bot"><Plus /> New bot</Button>}
      >
        {botStore.bots.length === 0 ? (
          <p className="text-support text-muted-foreground">{botsEnabled ? "None yet. A bot keeps a role and a memory, and works by itself until it needs you." : "Turn bots on to see and make them."}</p>
        ) : (
          <Rows label="Bots">
            {botStore.bots.map((bot) => (
              <Row
                key={bot.id}
                data-testid="bots-settings-bot-row"
                lead={<BotMascotAvatar botId={bot.id} roleTemplateId={bot.roleTemplateId} size="sm" paused={!!bot.paused} />}
                title={bot.name}
                note={`${bot.roleTitle}, on ${harnessNames.get(bot.harness) ?? (bot.harness === "claude" ? "Claude Code" : bot.harness)}`}
                state={bot.paused ? <StateWord tone="neutral">Paused</StateWord> : undefined}
                onOpen={() => setSelectedBotId(bot.id)}
                openLabel={`Settings of ${bot.name}`}
              />
            ))}
          </Rows>
        )}
      </Section>

      <SettingsCardGroup title="Accounts they use" note={`For every bot on ${thisComputer}. Slack and Telegram are connected on each bot.`}>
        <SettingsCardRow
          wrap
          data-testid="bots-settings-linear"
          label="Linear"
          description={linearStatus?.connected
            ? <Connected>{`Connected${linearStatus.viewer ? ` as ${linearStatus.viewer}` : ""}${linearStatus.workspace ? `, in ${linearStatus.workspace}` : ""}`}</Connected>
            : "So Linear knows which requests are yours."}
          control={
            <div className="flex items-center gap-2">
              {linearStatus?.connected ? (
                <>
                  <Button variant="ghost" size="sm" disabled={linearBusy} onClick={() => void handleDisconnectLinear()}>Disconnect</Button>
                  <Button variant="secondary" size="sm" disabled={linearBusy} onClick={() => openSettingRow("integrations.linear")}>Manage</Button>
                </>
              ) : (
                <>
                  <Button variant="ghost" size="sm" disabled={linearBusy} aria-expanded={linearKeyOpen} onClick={() => setLinearKeyOpen((v) => !v)}>Use a key</Button>
                  <Button variant="secondary" size="sm" disabled={linearBusy} onClick={() => void handleConnectLinearOAuth()}>
                    {linearBusy && <ProcessingMark size={14} tone="current" decorative />}
                    Connect Linear
                  </Button>
                </>
              )}
            </div>
          }
        >
          {linearKeyOpen && !linearStatus?.connected && (
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="password"
                value={linearKeyInput}
                onChange={(event) => setLinearKeyInput(event.target.value)}
                placeholder="Paste a Linear API key (lin_api_…)"
                aria-label="Linear API key"
                className={FIELD}
              />
              <Button size="sm" variant="secondary" disabled={linearBusy || !linearKeyInput.trim()} onClick={() => void handleSaveLinearKey()}>Save key</Button>
            </div>
          )}
          {linearError && <p role="alert" className="text-body text-destructive">{linearError}</p>}
        </SettingsCardRow>

        <SettingsCardRow
          wrap
          data-testid="bots-settings-github"
          label="GitHub"
          description={githubConnected
            ? <Connected>{`Connected${githubIdentity?.login || githubStatus?.account ? ` as @${githubIdentity?.login || githubStatus?.account}` : ""}${githubIdentity?.source === "pat" ? ", with a token" : githubIdentity?.source === "gh" ? ", with the GitHub CLI" : ""}`}</Connected>
            : githubStatus?.state === "missing"
              ? "The GitHub CLI is not installed. Install it, or use a token."
              : "So your bots know which comments are yours."}
          control={
            <div className="flex items-center gap-2">
              {githubConnected ? (
                <>
                  {githubIdentity?.patConfigured && <Button variant="ghost" size="sm" disabled={githubBusy} onClick={() => void handleRemoveGithubPat()}>Remove token</Button>}
                  <Button variant="secondary" size="sm" disabled={githubBusy} onClick={() => openSettingRow("integrations.github")}>Manage</Button>
                </>
              ) : (
                <>
                  <Button variant="ghost" size="sm" disabled={githubBusy} aria-expanded={githubPatOpen} onClick={() => setGithubPatOpen((v) => !v)}>Use a token</Button>
                  <Button variant="secondary" size="sm" disabled={githubBusy} onClick={() => openSettingRow("integrations.github")}>Connect GitHub</Button>
                </>
              )}
            </div>
          }
        >
          {githubPatOpen && !githubConnected && (
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="password"
                value={githubPatInput}
                onChange={(event) => setGithubPatInput(event.target.value)}
                placeholder="Paste a personal access token (ghp_… or github_pat_…)"
                aria-label="GitHub personal access token"
                className={FIELD}
              />
              <Button size="sm" variant="secondary" disabled={githubBusy || !githubPatInput.trim()} onClick={() => void handleSaveGithubPat()}>Save token</Button>
            </div>
          )}
          {githubError && <p role="alert" className="text-body text-destructive">{githubError}</p>}
        </SettingsCardRow>

        <SettingsCardRow
          wrap
          data-testid="bots-settings-google"
          label="Google"
          description={googleBusy
            ? "Finish signing in, in your browser."
            : `Lets your bots use Gmail, Calendar and Drive. Your sign-in stays on this computer.${googleAccounts.length > 0 || googleConfig?.configured ? "" : " Setting it up takes about 10 minutes."}`}
          control={
            <div className="flex items-center gap-2">
              {googleAccounts.length === 0 && !googleSetupOpen && !googleConfig?.configured && (
                <Button variant="ghost" size="sm" disabled={googleBusy} onClick={() => googleFileInputRef.current?.click()} title="A setup file from your team" data-testid="bots-settings-google-import">Import file</Button>
              )}
              <Button variant="secondary" size="sm" disabled={googleBusy} onClick={() => void handleSetUpGoogle()} data-testid="bots-settings-setup-google">
                {googleBusy && <ProcessingMark size={14} tone="current" decorative />}
                {googleAccounts.length > 0 ? "Add another account" : googleConfig?.configured ? "Sign in with Google" : "Set up Google"}
              </Button>
            </div>
          }
        >
          <input
            ref={googleFileInputRef}
            type="file"
            accept=".json,application/json"
            onChange={(event) => void handleImportGoogleFile(event)}
            className="hidden"
            data-testid="bots-settings-google-file-input"
          />
          {googleAccounts.map((acct) => (
            <div key={acct.email} className="flex items-center justify-between gap-3" data-testid="bots-settings-google-account">
              <span className="min-w-0 truncate text-body"><Connected>{acct.email}</Connected></span>
              <Button variant="ghost" size="sm" disabled={googleBusy} onClick={() => void handleDisconnectGoogle(acct.email)}>Disconnect</Button>
            </div>
          ))}
          {googleSetupOpen && (
            <div className="flex flex-col gap-3 border-t border-hairline pt-3" data-testid="bots-settings-google-setup-panel">
              <div className="flex items-start justify-between gap-4">
                <p className="max-w-[56ch] text-support leading-relaxed text-muted-foreground">
                  Make a Desktop app client in Google Cloud, then import its file or paste its ID. It stays on this computer.
                </p>
                <Button variant="ghost" size="sm" className="shrink-0" onClick={() => void openExternalWebUrl(GOOGLE_CONSOLE_CREDENTIALS_URL)}>
                  Google Cloud <ExternalLink className="size-3" />
                </Button>
              </div>
              <input
                type="text"
                value={googleClientIdInput}
                onChange={(event) => setGoogleClientIdInput(event.target.value)}
                placeholder="Client ID (….apps.googleusercontent.com)"
                aria-label="Google OAuth Client ID"
                className={FIELD}
              />
              <input
                type="password"
                value={googleClientSecretInput}
                onChange={(event) => setGoogleClientSecretInput(event.target.value)}
                placeholder="Client secret, if it has one"
                aria-label="Google OAuth Client Secret"
                className={FIELD}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" disabled={googleBusy || !googleClientIdInput.trim()} onClick={() => void handleSaveGoogleClientAndSignIn()}>
                  {googleBusy && <ProcessingMark size={12} tone="current" decorative />}
                  Save and sign in
                </Button>
                <Button variant="secondary" size="sm" disabled={googleBusy} onClick={() => googleFileInputRef.current?.click()}>
                  <Upload className="size-3" /> Import JSON file
                </Button>
                {firstBot && <Button variant="ghost" size="sm" onClick={() => openSelectedBot(firstBot.id)}>Open {firstBot.name}&apos;s chat</Button>}
                <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setGoogleSetupOpen(false)}>Cancel</Button>
              </div>
            </div>
          )}
          {googleError && <p role="alert" className="text-body text-destructive" data-testid="bots-settings-google-error">{googleError}</p>}
          {googleNotice && !googleError && <p role="status" className="text-support text-muted-foreground">{googleNotice}</p>}
        </SettingsCardRow>

        <SettingsCardRow
          wrap
          label="Composio"
          description="One key lets every bot here use the apps you connect at Composio, which holds those sign-ins. The key stays on this computer; bots never see it."
          control={
            <Button variant="ghost" size="sm" onClick={() => void openExternalWebUrl("https://app.composio.dev")}>
              Get a key <ExternalLink className="size-3" />
            </Button>
          }
        >
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="password"
              value={composioInput}
              onChange={(event) => setComposioInput(event.target.value)}
              placeholder={composioSaved ? "A key is saved. Paste another to replace it" : "Paste your key"}
              aria-label="Composio project key"
              className={FIELD}
            />
            <Button variant="secondary" size="sm" disabled={!composioInput.trim()} onClick={handleSaveComposioKey}>Add key</Button>
          </div>
        </SettingsCardRow>

        {(slackService?.connected || telegramService?.connected) && (
          <SettingsCardRow
            label="Slack and Telegram"
            description={[slackService?.connected && `Slack: ${slackStatus}.`, telegramService?.connected && `Telegram: ${telegramStatus}.`, "Connected for each bot, in the bot's own Apps."].filter(Boolean).join(" ")}
          />
        )}
      </SettingsCardGroup>

      <Section fold title="Cleaning up" data-testid="bots-settings-cleanup">
        <div className="flex items-start justify-between gap-6">
          <div className="min-w-0 flex-1">
            <p className="text-body font-medium text-foreground">Delete finished bot workspaces</p>
            <p className="mt-1 max-w-[60ch] text-support text-muted-foreground">
              Removed once a bot finishes and its work is landed, or after 7 idle days. Uncommitted changes keep the workspace, and unmerged branches are kept.
            </p>
          </div>
          <Switch aria-label="Delete finished bot workspaces" checked={deleteFinishedWorkspaces} onCheckedChange={handleToggleCleanup} />
        </div>
      </Section>

      <NewBotModal
        open={newBotOpen}
        onClose={() => setNewBotOpen(false)}
        onCreated={(created) => {
          setBotsSidebarSkipped(false);
          openSelectedBot(created.id);
        }}
        onManageHosts={onManageHosts}
        onManageProjects={onManageProjects}
      />
    </div>
  );
}

const FIELD = "tx-field h-8 min-w-56 flex-1 rounded-[10px] bg-transparent px-3 text-body text-foreground outline-none placeholder:text-faint";

function Connected({ children }: { children: string }) {
  return <span className="inline-flex max-w-full items-center gap-1.5"><CheckCircle2 aria-hidden className="size-3.5 shrink-0 text-add" /><span className="truncate">{children}</span></span>;
}
