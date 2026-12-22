import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Monitor,
  Plus,
  Upload,
  UserRound,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { setBotsSidebarSkipped } from "@/components/bots/BotsSidebarSection";
import { NewBotModal } from "@/components/bots/NewBotModal";
import { BotMascotAvatar } from "@/components/bots/BotMascotAvatar";
import { BotAppLogo } from "./BotAppLogo";
import { BotDetailSettings } from "./BotDetailSettings";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/controls";
import { useAccount } from "@/lib/account";
import { errorMessage, experimental, gh, issues, type AccountGithubIdentity, type GitHubConnectionStatus, type LinearStatus } from "@/lib/api";
import { useChatApps } from "@/lib/botChatApps";
import { useBotStore } from "@/lib/bots";
import { cn } from "@/lib/cn";
import { useExperimentalSettings } from "@/lib/experimentalSettings";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { googlePluginAuth, type GoogleOAuthConfig, type GooglePluginAccount } from "@/lib/googlePluginAuth";
import { familyNow } from "@/lib/platform";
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

function localHostLabel(): string {
  const family = familyNow();
  if (family === "windows") return "Local Windows";
  if (family === "macos") return "Local Mac";
  return "Local Linux";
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
 * Settings → Bots page:
 * Enable bots switch, automatic workspace cleanup, account Linear/GitHub links,
 * Local machine bot list with "+ New bot" modal trigger, Connectors list,
 * Connect Google setup, and Composio API key entry.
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
  const account = useAccount();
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
  const [accountOpen, setAccountOpen] = useState(true);
  const [hostOpen, setHostOpen] = useState(true);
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
      void googlePluginAuth.syncRuntime(GOOGLE_WORKSPACE_PLUGINS).catch(() => {});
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
      void googlePluginAuth.syncRuntime(GOOGLE_WORKSPACE_PLUGINS).catch(() => {});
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
      void googlePluginAuth.syncRuntime(GOOGLE_WORKSPACE_PLUGINS).catch(() => {});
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

  const hostLabel = localHostLabel();
  const signedIn = account.status.state === "signed-in";
  const accountSummary = signedIn
    ? account.status.identity?.email || account.status.identity?.name || "Signed in"
    : "Not signed in";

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
      {/* Enable bots row */}
      <div className="flex items-start justify-between gap-6">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">Enable bots</p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            Shows bots on this computer, including bots on your servers, and lets this computer&apos;s bots take messages and run automations. Turning this off hides them; their folders, memory and chats stay where they are.
          </p>
          {toggleError && (
            <p role="alert" className="mt-2 text-xs text-destructive">
              {toggleError}
            </p>
          )}
        </div>
        <Switch
          aria-label="Enable bots"
          checked={botsEnabled}
          disabled={togglingBots}
          onCheckedChange={(on) => void handleToggleBots(on)}
          data-testid="bots-settings-enable-switch"
        />
      </div>

      {/* Automatic cleanup */}
      <section className="flex flex-col gap-2.5">
        <h3 className="text-xs font-semibold text-foreground">Automatic cleanup</h3>
        <div className="flex items-start justify-between gap-6 rounded-xl border border-hairline bg-card/55 px-4 py-3.5">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-foreground">Delete finished bot workspaces</p>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
              Removed once a bot finishes and its work is landed, or after 7 idle days. Uncommitted changes keep the workspace, and unmerged branches are kept.
            </p>
          </div>
          <Switch
            aria-label="Delete finished bot workspaces"
            checked={deleteFinishedWorkspaces}
            onCheckedChange={handleToggleCleanup}
          />
        </div>
      </section>

      {/* Account section (Linear + GitHub) */}
      <section className="flex flex-col gap-3">
        <button
          type="button"
          onClick={() => setAccountOpen((open) => !open)}
          className="flex w-full items-center gap-2 text-left outline-none"
        >
          <UserRound className="size-4 shrink-0 text-muted-foreground" />
          <span className="text-sm font-medium text-foreground">TerminalX account</span>
          <span className="truncate text-xs text-faint">
            {accountSummary} · {hostLabel}
          </span>
          <ChevronDown
            className={cn(
              "ml-auto size-4 shrink-0 text-muted-foreground transition-transform",
              !accountOpen && "-rotate-90",
            )}
          />
        </button>

        {accountOpen && (
          <div className="flex flex-col gap-5 pt-1">
            {/* Linear */}
            <div className="flex flex-col gap-2" data-testid="bots-settings-linear">
              <div>
                <p className="text-sm font-medium text-foreground">Linear</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Your Linear account in each workspace, so Linear knows your requests are yours.
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <span className="flex items-center gap-2 text-xs text-muted-foreground">
                  {linearStatus?.connected ? (
                    <>
                      <CheckCircle2 className="size-3.5 shrink-0 text-add" />
                      <span>
                        Connected{linearStatus.viewer ? ` as ${linearStatus.viewer}` : ""}
                        {linearStatus.workspace ? ` · ${linearStatus.workspace}` : ""}
                      </span>
                    </>
                  ) : (
                    <span>Not connected yet.</span>
                  )}
                </span>
                <div className="flex shrink-0 items-center gap-2">
                  {linearStatus?.connected ? (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={linearBusy}
                        onClick={() => openSettingRow("integrations.linear")}
                      >
                        Manage
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={linearBusy}
                        onClick={() => void handleDisconnectLinear()}
                      >
                        Disconnect
                      </Button>
                    </>
                  ) : (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={linearBusy}
                        onClick={() => void handleConnectLinearOAuth()}
                      >
                        {linearBusy && <ProcessingMark size={14} tone="current" decorative />}
                        Connect Linear
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={linearBusy}
                        onClick={() => setLinearKeyOpen((v) => !v)}
                      >
                        API key
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => openSettingRow("integrations.linear")}
                      >
                        Manage
                      </Button>
                    </>
                  )}
                </div>
              </div>
              {linearKeyOpen && !linearStatus?.connected && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <input
                    type="password"
                    value={linearKeyInput}
                    onChange={(event) => setLinearKeyInput(event.target.value)}
                    placeholder="Paste Linear API key (lin_api_…)"
                    aria-label="Linear API key"
                    className="h-9 min-w-[220px] flex-1 rounded-lg border border-hairline-strong bg-well px-3 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={linearBusy || !linearKeyInput.trim()}
                    onClick={() => void handleSaveLinearKey()}
                  >
                    Save key
                  </Button>
                </div>
              )}
              {linearError && (
                <p role="alert" className="text-xs text-destructive">{linearError}</p>
              )}
            </div>

            {/* GitHub */}
            <div className="flex flex-col gap-2" data-testid="bots-settings-github">
              <div>
                <p className="text-sm font-medium text-foreground">GitHub</p>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  Your GitHub account, so your bots know which comments are yours.
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <span className="flex items-center gap-2 text-xs text-muted-foreground">
                  {githubStatus?.state === "connected" || githubIdentity?.login ? (
                    <>
                      <CheckCircle2 className="size-3.5 shrink-0 text-add" />
                      <span>
                        Connected{githubIdentity?.login || githubStatus?.account ? ` as @${githubIdentity?.login || githubStatus?.account}` : ""}
                        {githubIdentity?.source === "pat" ? " · Personal access token" : githubIdentity?.source === "gh" ? " · GitHub CLI" : ""}
                      </span>
                    </>
                  ) : (
                    <span>
                      {githubStatus?.state === "missing"
                        ? "GitHub CLI not installed — connect with a token or install gh."
                        : "Not connected yet."}
                    </span>
                  )}
                </span>
                <div className="flex shrink-0 items-center gap-2">
                  {githubStatus?.state === "connected" || githubIdentity?.login ? (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={githubBusy}
                        onClick={() => openSettingRow("integrations.github")}
                      >
                        Manage
                      </Button>
                      {githubIdentity?.patConfigured && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={githubBusy}
                          onClick={() => void handleRemoveGithubPat()}
                        >
                          Remove token
                        </Button>
                      )}
                    </>
                  ) : (
                    <>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={githubBusy}
                        onClick={() => openSettingRow("integrations.github")}
                      >
                        Connect GitHub
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={githubBusy}
                        onClick={() => setGithubPatOpen((v) => !v)}
                      >
                        Use token
                      </Button>
                    </>
                  )}
                </div>
              </div>
              {githubPatOpen && !(githubStatus?.state === "connected" || githubIdentity?.login) && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <input
                    type="password"
                    value={githubPatInput}
                    onChange={(event) => setGithubPatInput(event.target.value)}
                    placeholder="Paste GitHub personal access token (ghp_… / github_pat_…)"
                    aria-label="GitHub personal access token"
                    className="h-9 min-w-[220px] flex-1 rounded-lg border border-hairline-strong bg-well px-3 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
                  />
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={githubBusy || !githubPatInput.trim()}
                    onClick={() => void handleSaveGithubPat()}
                  >
                    Save token
                  </Button>
                </div>
              )}
              {githubError && (
                <p role="alert" className="text-xs text-destructive">{githubError}</p>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Local Host Bots & Connectors */}
      <section className="flex flex-col gap-4 border-t border-hairline/70 pt-5">
        <button
          type="button"
          onClick={() => setHostOpen((open) => !open)}
          className="flex w-full items-center gap-2 text-left outline-none"
        >
          <Monitor className="size-4 shrink-0 text-muted-foreground" />
          <span className="text-sm font-medium text-foreground">{hostLabel}</span>
          <ChevronDown
            className={cn(
              "ml-auto size-4 shrink-0 text-muted-foreground transition-transform",
              !hostOpen && "-rotate-90",
            )}
          />
        </button>

        {hostOpen && (
          <div className="flex flex-col gap-6">
            {/* Bots list on this computer */}
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted-foreground">Bots</span>
                <Button
                  variant="outline"
                  size="xs"
                  disabled={!botsEnabled}
                  onClick={() => setNewBotOpen(true)}
                  data-testid="bots-settings-new-bot"
                >
                  <Plus /> New bot
                </Button>
              </div>

              {botStore.bots.length === 0 ? (
                <div className="rounded-xl border border-hairline bg-card/55 px-4 py-3 text-xs text-muted-foreground">
                  {botsEnabled ? "No bots on this computer yet." : "Enable bots above to view and create bots."}
                </div>
              ) : (
                <div className="flex flex-col gap-1.5">
                  {botStore.bots.map((bot) => {
                    const harnessLabel = harnessNames.get(bot.harness) ?? (bot.harness === "claude" ? "Claude Code" : bot.harness);
                    return (
                      <button
                        key={bot.id}
                        type="button"
                        onClick={() => setSelectedBotId(bot.id)}
                        className="group flex w-full items-center gap-3 rounded-xl border border-hairline bg-card/65 px-3.5 py-2.5 text-left transition-colors hover:border-hairline-strong hover:bg-card"
                        data-testid="bots-settings-bot-row"
                      >
                        <BotMascotAvatar
                          botId={bot.id}
                          roleTemplateId={bot.roleTemplateId}
                          size="sm"
                          paused={!!bot.paused}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-foreground">{bot.name}</span>
                          <span className="block truncate text-xs text-muted-foreground">
                            {harnessLabel} · {bot.paused ? "Paused" : "Active"}
                          </span>
                        </span>
                        <ChevronRight className="size-4 shrink-0 text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-foreground" />
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Connectors */}
            <div className="flex flex-col gap-2">
              <div>
                <h3 className="text-sm font-semibold text-foreground">Connectors</h3>
                <p className="mt-0.5 text-xs text-muted-foreground">Where people can reach your bots.</p>
              </div>
              <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/55">
                <ConnectorRow
                  icon={<BotAppLogo id="slack" size="xs" added={!!slackService?.connected} />}
                  name="Slack"
                  status={slackStatus}
                />
                <ConnectorRow
                  icon={<BotAppLogo id="discord" size="xs" className="opacity-65" />}
                  name="Discord"
                  status="Coming soon"
                  muted
                />
                <ConnectorRow
                  icon={<BotAppLogo id="telegram" size="xs" added={!!telegramService?.connected} />}
                  name="Telegram"
                  status={telegramStatus}
                />
                <ConnectorRow
                  icon={<BotAppLogo id="feishu" size="xs" />}
                  name="Feishu / Lark"
                  status="No bots on Feishu / Lark yet"
                />
                <ConnectorRow
                  icon={<BotAppLogo id="google" size="xs" added={googleAccounts.length > 0} />}
                  name="Google"
                  status={
                    googleAccounts.length === 1
                      ? googleAccounts[0].email
                      : googleAccounts.length > 1
                        ? `${googleAccounts.length} accounts connected`
                        : googleConfig?.configured
                          ? "Ready to sign in"
                          : "Not connected yet"
                  }
                />
                <ConnectorRow
                  icon={<BotAppLogo id="linear" size="xs" added={!!linearStatus?.connected} />}
                  name="Linear"
                  status={
                    linearStatus?.connected
                      ? linearStatus.workspace || linearStatus.viewer || "Connected"
                      : "Not connected yet"
                  }
                  onClick={() => openSettingRow("integrations.linear")}
                />
                <ConnectorRow
                  icon={<BotAppLogo id="github" size="xs" added={githubStatus?.state === "connected" || Boolean(githubIdentity?.login)} />}
                  name="GitHub"
                  status={
                    githubStatus?.state === "connected" || githubIdentity?.login
                      ? `@${githubIdentity?.login || githubStatus?.account || "connected"}`
                      : "Not connected yet"
                  }
                  onClick={() => openSettingRow("integrations.github")}
                />
              </div>
            </div>

            {/* Connect Google */}
            <div className="flex flex-col gap-2.5" data-testid="bots-settings-google">
              <div className="flex items-center gap-2.5">
                <BotAppLogo id="google" size="xs" added={googleAccounts.length > 0} />
                <h3 className="text-sm font-semibold text-foreground">Connect Google</h3>
              </div>
              <p className="text-xs text-muted-foreground">
                Give your bots access to Gmail, Calendar and Drive. Your sign-in stays on this computer.
              </p>

              <input
                ref={googleFileInputRef}
                type="file"
                accept=".json,application/json"
                onChange={(event) => void handleImportGoogleFile(event)}
                className="hidden"
                data-testid="bots-settings-google-file-input"
              />

              {googleAccounts.length > 0 && (
                <div className="flex flex-col gap-1.5 pt-0.5">
                  {googleAccounts.map((acct) => (
                    <div
                      key={acct.email}
                      className="flex items-center justify-between gap-3 rounded-xl border border-hairline bg-card/60 px-3.5 py-2.5"
                      data-testid="bots-settings-google-account"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <CheckCircle2 className="size-4 shrink-0 text-add" />
                        <div className="min-w-0">
                          <p className="truncate text-xs font-medium text-foreground">{acct.email}</p>
                          <p className="truncate text-2xs text-muted-foreground">Connected · Gmail, Calendar, Drive</p>
                        </div>
                      </div>
                      <Button
                        variant="outline"
                        size="xs"
                        disabled={googleBusy}
                        onClick={() => void handleDisconnectGoogle(acct.email)}
                      >
                        Disconnect
                      </Button>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-3 pt-0.5">
                <Button
                  size="sm"
                  disabled={googleBusy}
                  className="bg-foreground text-background hover:bg-foreground/90"
                  onClick={() => void handleSetUpGoogle()}
                  data-testid="bots-settings-setup-google"
                >
                  {googleBusy && <ProcessingMark size={14} tone="current" decorative />}
                  {googleAccounts.length > 0
                    ? "Add another account"
                    : googleConfig?.configured
                      ? "Sign in with Google"
                      : "Set up Google"}
                </Button>
                <span className="text-xs text-muted-foreground">
                  {googleBusy
                    ? "Complete sign-in in your browser…"
                    : googleConfig?.configured
                      ? `OAuth client ready${googleConfig.clientIdMasked ? ` (${googleConfig.clientIdMasked})` : ""}`
                      : "Connects Gmail, Calendar & Drive locally"}
                </span>
              </div>

              {googleSetupOpen && (
                <div className="flex flex-col gap-3 rounded-xl border border-hairline-strong bg-card/70 p-4" data-testid="bots-settings-google-setup-panel">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-foreground">Google Desktop OAuth setup</p>
                      <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                        Import a Google Cloud Desktop OAuth JSON file, or paste your Client ID below. Credentials stay in your OS Keychain.
                      </p>
                    </div>
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => void openExternalWebUrl(GOOGLE_CONSOLE_CREDENTIALS_URL)}
                    >
                      Google Cloud <ExternalLink className="size-3" />
                    </Button>
                  </div>

                  <div className="flex flex-col gap-2">
                    <input
                      type="text"
                      value={googleClientIdInput}
                      onChange={(event) => setGoogleClientIdInput(event.target.value)}
                      placeholder="Google OAuth Client ID (….apps.googleusercontent.com)"
                      aria-label="Google OAuth Client ID"
                      className="h-9 w-full rounded-lg border border-hairline-strong bg-well px-3 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
                    />
                    <input
                      type="password"
                      value={googleClientSecretInput}
                      onChange={(event) => setGoogleClientSecretInput(event.target.value)}
                      placeholder="Client Secret (optional for Desktop OAuth clients)"
                      aria-label="Google OAuth Client Secret"
                      className="h-9 w-full rounded-lg border border-hairline-strong bg-well px-3 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
                    />
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="xs"
                      disabled={googleBusy || !googleClientIdInput.trim()}
                      className="bg-foreground text-background hover:bg-foreground/90"
                      onClick={() => void handleSaveGoogleClientAndSignIn()}
                    >
                      {googleBusy && <ProcessingMark size={12} tone="current" decorative />}
                      Save &amp; Sign in
                    </Button>
                    <Button
                      variant="outline"
                      size="xs"
                      disabled={googleBusy}
                      onClick={() => googleFileInputRef.current?.click()}
                    >
                      <Upload className="size-3" /> Import JSON file
                    </Button>
                    {firstBot && (
                      <Button
                        variant="ghost"
                        size="xs"
                        onClick={() => openSelectedBot(firstBot.id)}
                      >
                        Open {firstBot.name}&apos;s chat
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="xs"
                      className="ml-auto"
                      onClick={() => setGoogleSetupOpen(false)}
                    >
                      Cancel
                    </Button>
                  </div>
                </div>
              )}

              {googleError && (
                <p role="alert" className="text-xs text-destructive" data-testid="bots-settings-google-error">
                  {googleError}
                </p>
              )}
              {googleNotice && !googleError && (
                <p role="status" className="text-xs text-add">
                  {googleNotice}
                </p>
              )}

              {googleAccounts.length === 0 && !googleSetupOpen && (
                <>
                  <p className="text-xs text-faint">About 10 minutes</p>
                  <p className="text-xs text-muted-foreground">
                    Have a setup file from your team?{" "}
                    <button
                      type="button"
                      disabled={googleBusy}
                      onClick={() => googleFileInputRef.current?.click()}
                      className="font-medium text-foreground underline-offset-2 hover:underline disabled:opacity-50"
                      data-testid="bots-settings-google-import"
                    >
                      Import file
                    </button>
                  </p>
                </>
              )}
            </div>

            {/* Composio key */}
            <div className="flex flex-col gap-2">
              <h3 className="text-sm font-semibold text-foreground">Composio key</h3>
              <p className="text-xs leading-relaxed text-muted-foreground">
                One key for every bot on this computer, for the apps you connect at Composio. Your app sign-ins are held by Composio.
              </p>
              <p className="text-xs leading-relaxed text-muted-foreground">
                Your Composio project key lets your bots use the apps you connect there. It stays on this computer; bots never see it.
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <input
                  type="password"
                  value={composioInput}
                  onChange={(event) => setComposioInput(event.target.value)}
                  placeholder={composioSaved ? "Key saved on this computer — paste to replace" : "Paste your key"}
                  aria-label="Composio project key"
                  className="h-9 min-w-[220px] flex-1 rounded-lg border border-hairline-strong bg-well px-3 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
                />
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!composioInput.trim()}
                  onClick={handleSaveComposioKey}
                >
                  Add key
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => void openExternalWebUrl("https://app.composio.dev")}
                >
                  Get a key <ExternalLink className="size-3" />
                </Button>
              </div>
            </div>
          </div>
        )}
      </section>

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

function ConnectorRow({
  icon,
  name,
  status,
  muted = false,
  onClick,
}: {
  icon: React.ReactNode;
  name: string;
  status: string;
  muted?: boolean;
  onClick?: () => void;
}) {
  const inner = (
    <>
      <span className={cn("inline-flex items-center gap-3 text-sm font-medium", muted ? "text-muted-foreground" : "text-foreground")}>
        <span className="inline-flex size-5 shrink-0 items-center justify-center">{icon}</span>
        <span>{name}</span>
      </span>
      <span className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
        <span className="truncate">{status}</span>
        {onClick && <ChevronRight className="size-3.5 shrink-0 text-faint" />}
      </span>
    </>
  );
  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left transition-colors hover:bg-veil"
      >
        {inner}
      </button>
    );
  }
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3">
      {inner}
    </div>
  );
}
