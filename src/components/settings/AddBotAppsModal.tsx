import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Link2,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "@/icons";
import { ProcessingMark } from "@/components/ui/StatusPinwheel";
import { errorMessage, gh, issues } from "@/lib/api";
import { cn } from "@/lib/cn";
import { openExternalWebUrl } from "@/lib/externalUrl";
import { googlePluginAuth, type GooglePluginAccount } from "@/lib/googlePluginAuth";
import { mcp, type McpAuth, type McpServerRow, type McpStatus } from "@/lib/mcpServers";
import { openSettingRow } from "@/lib/settingsLinks";
import type { SettingId } from "./settingsRegistry";
import { BotAppLogo } from "./BotAppLogo";

export type BotAppCategory =
  | "all"
  | "coding"
  | "chat"
  | "monitoring"
  | "docs"
  | "more"
  | "composio"
  | "custom";

export interface BotAppUrlSiteChoice {
  name: string;
  place: string;
  value: string;
}

export type BotAppUrlVariable = {
  key: string;
  label: string;
  default: string;
} & (
  | { choices: readonly BotAppUrlSiteChoice[] }
  | { placeholder: string; hint: string }
);

export interface BotAppCatalogItem {
  id: string;
  name: string;
  description: string;
  category: Exclude<BotAppCategory, "all" | "custom">;
  section: "direct" | "composio";
  badgeBg: string;
  badgeFg: string;
  glyph: string;
  /** Exact vendor remote MCP URL (may contain `{key}` placeholder filled by `variable`). */
  mcpUrl?: string;
  /** How this MCP server authenticates: `oauth` opens browser sign-in, `none` connects directly. */
  mcpAuth?: McpAuth;
  /** Optional site/host blank filled before adding (Datadog site, Intercom region, GitLab host). */
  variable?: BotAppUrlVariable;
  /** Optional native settings row fallback (e.g. GitHub / Linear). */
  settingsRow?: SettingId;
}

export interface CustomBotApp {
  id: string;
  name: string;
  url: string;
  auth?: McpAuth;
  mcpKey?: string;
}

export interface BotConnectedAppsState {
  appIds: string[];
  custom: CustomBotApp[];
}

const COMPOSIO_STORAGE_KEY = "terminalx.bots.composioKey.v1";

const GOOGLE_BOT_SCOPES = [
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/gmail.modify",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/calendar",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/presentations",
];

/**
 * Full "Add apps to <bot>" catalog with vendor MCP endpoints,
 * URL site/region variables, native integrations, and Composio apps.
 */
export const BOT_APPS_CATALOG: BotAppCatalogItem[] = [
  // Direct apps — Coding
  {
    id: "github",
    name: "GitHub",
    description: "Mentions and events on issues and PRs",
    category: "coding",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#181717",
    glyph: "GH",
    settingsRow: "integrations.github",
  },
  {
    id: "vercel",
    name: "Vercel",
    description: "Check deployments and read their logs",
    category: "coding",
    section: "direct",
    badgeBg: "#0A0A0A",
    badgeFg: "#FFFFFF",
    glyph: "▲",
    mcpUrl: "https://mcp.vercel.com",
    mcpAuth: "oauth",
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    description: "Manage Workers, DNS and the rest of an account",
    category: "coding",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#F38020",
    glyph: "CF",
    mcpUrl: "https://mcp.cloudflare.com/mcp",
    mcpAuth: "oauth",
  },
  {
    id: "supabase",
    name: "Supabase",
    description: "Query databases and manage projects",
    category: "coding",
    section: "direct",
    badgeBg: "#111C18",
    badgeFg: "#3ECF8E",
    glyph: "SB",
    mcpUrl: "https://mcp.supabase.com/mcp",
    mcpAuth: "oauth",
  },
  {
    id: "neon",
    name: "Neon",
    description: "Run SQL and manage Postgres branches",
    category: "coding",
    section: "direct",
    badgeBg: "#0A1412",
    badgeFg: "#00E599",
    glyph: "N",
    mcpUrl: "https://mcp.neon.tech/mcp",
    mcpAuth: "oauth",
  },
  {
    id: "netlify",
    name: "Netlify",
    description: "Deploy sites and check their builds",
    category: "coding",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#00C7B7",
    glyph: "NL",
    mcpUrl: "https://mcp.netlify.com/mcp",
    mcpAuth: "oauth",
  },
  {
    id: "gitlab",
    name: "GitLab",
    description: "Read and update issues and merge requests",
    category: "coding",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#FC6D26",
    glyph: "GL",
    mcpUrl: "https://{host}/api/v4/mcp",
    mcpAuth: "oauth",
    variable: {
      key: "host",
      label: "GitLab address (optional)",
      default: "gitlab.com",
      placeholder: "gitlab.example.com",
      hint: "For self-managed or Dedicated. Leave empty for GitLab.com.",
    },
  },
  {
    id: "context7",
    name: "Context7",
    description: "Current docs and examples for code libraries",
    category: "coding",
    section: "direct",
    badgeBg: "#173C2B",
    badgeFg: "#6EE7B7",
    glyph: "C7",
    mcpUrl: "https://mcp.context7.com/mcp",
    mcpAuth: "none",
  },

  // Chat
  {
    id: "slack",
    name: "Slack",
    description: "Messages and mentions",
    category: "chat",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#4A154B",
    glyph: "#",
  },
  {
    id: "telegram",
    name: "Telegram",
    description: "Groups, topics, and direct messages",
    category: "chat",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#26A5E4",
    glyph: "TG",
  },
  {
    id: "feishu",
    name: "Feishu / Lark",
    description: "Groups, threads, and direct messages",
    category: "chat",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#00D6B9",
    glyph: "FL",
  },

  // Monitoring
  {
    id: "sentry",
    name: "Sentry",
    description: "Look into errors and the events behind them",
    category: "monitoring",
    section: "direct",
    badgeBg: "#2E2144",
    badgeFg: "#C4B5FD",
    glyph: "S",
    mcpUrl: "https://mcp.sentry.dev/mcp",
    mcpAuth: "oauth",
  },
  {
    id: "datadog",
    name: "Datadog",
    description: "Search logs, metrics and monitors",
    category: "monitoring",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#632CA6",
    glyph: "DD",
    mcpUrl: "https://mcp.{site}/v1/mcp",
    mcpAuth: "oauth",
    variable: {
      key: "site",
      label: "Datadog site",
      default: "datadoghq.com",
      choices: [
        { name: "US1", place: "US East", value: "datadoghq.com" },
        { name: "US3", place: "US West", value: "us3.datadoghq.com" },
        { name: "US5", place: "US Central", value: "us5.datadoghq.com" },
        { name: "EU", place: "Europe", value: "datadoghq.eu" },
        { name: "AP1", place: "Japan", value: "ap1.datadoghq.com" },
        { name: "AP2", place: "Australia", value: "ap2.datadoghq.com" },
        { name: "UK1", place: "United Kingdom", value: "uk1.datadoghq.com" },
      ],
    },
  },
  {
    id: "posthog",
    name: "PostHog",
    description: "Query product analytics and feature flags",
    category: "monitoring",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#1D4AFF",
    glyph: "PH",
    mcpUrl: "https://mcp.posthog.com/mcp",
    mcpAuth: "oauth",
  },

  // Docs and projects
  {
    id: "linear",
    name: "Linear",
    description: "Assigned issues and mentions",
    category: "docs",
    section: "direct",
    badgeBg: "#111216",
    badgeFg: "#E4E4E7",
    glyph: "LN",
    mcpUrl: "https://mcp.linear.app/mcp",
    mcpAuth: "oauth",
    settingsRow: "integrations.linear",
  },
  {
    id: "atlassian",
    name: "Atlassian",
    description: "Jira issues and Confluence pages",
    category: "docs",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#0052CC",
    glyph: "AT",
    mcpUrl: "https://mcp.atlassian.com/v2/mcp",
    mcpAuth: "oauth",
  },
  {
    id: "notion",
    name: "Notion",
    description: "Search, read and edit pages",
    category: "docs",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#111111",
    glyph: "No",
    mcpUrl: "https://mcp.notion.com/mcp",
    mcpAuth: "oauth",
  },
  {
    id: "clickup",
    name: "ClickUp",
    description: "Manage tasks, lists and docs",
    category: "docs",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#7B68EE",
    glyph: "CU",
    mcpUrl: "https://mcp.clickup.com/mcp",
    mcpAuth: "oauth",
  },
  {
    id: "airtable",
    name: "Airtable",
    description: "Query and edit bases, tables and records",
    category: "docs",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#18BFFF",
    glyph: "AT",
    mcpUrl: "https://mcp.airtable.com/mcp",
    mcpAuth: "oauth",
  },
  {
    id: "todoist",
    name: "Todoist",
    description: "Add, sort and complete tasks",
    category: "docs",
    section: "direct",
    badgeBg: "#E44332",
    badgeFg: "#FFFFFF",
    glyph: "TD",
    mcpUrl: "https://ai.todoist.net/mcp",
    mcpAuth: "oauth",
  },
  {
    id: "zapier",
    name: "Zapier",
    description: "Run actions in the apps you set up in Zapier",
    category: "docs",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#FF4F00",
    glyph: "ZP",
    mcpUrl: "https://mcp.zapier.com/api/v1/connect",
    mcpAuth: "oauth",
  },

  // More (Mail, Sales, etc.)
  {
    id: "google",
    name: "Google",
    description: "Gmail, Calendar and Drive, as you",
    category: "more",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#4285F4",
    glyph: "G",
  },
  {
    id: "granola",
    name: "Granola",
    description: "Search meeting notes and transcripts",
    category: "more",
    section: "direct",
    badgeBg: "#9FC131",
    badgeFg: "#1A2E05",
    glyph: "GR",
    mcpUrl: "https://mcp.granola.ai/mcp",
    mcpAuth: "oauth",
  },
  {
    id: "stripe",
    name: "Stripe",
    description: "Look up payments, customers and subscriptions",
    category: "more",
    section: "direct",
    badgeBg: "#FFFFFF",
    badgeFg: "#635BFF",
    glyph: "ST",
    mcpUrl: "https://mcp.stripe.com",
    mcpAuth: "oauth",
  },
  {
    id: "intercom",
    name: "Intercom",
    description: "Search conversations, contacts and articles",
    category: "more",
    section: "direct",
    badgeBg: "#111827",
    badgeFg: "#FFFFFF",
    glyph: "IC",
    mcpUrl: "https://mcp.{site}/mcp",
    mcpAuth: "oauth",
    variable: {
      key: "site",
      label: "Intercom region",
      default: "intercom.com",
      choices: [
        { name: "US", place: "United States", value: "intercom.com" },
        { name: "EU", place: "Europe", value: "eu.intercom.com" },
      ],
    },
  },

  // With Composio
  {
    id: "outlook",
    name: "Outlook",
    description: "Mail, calendar and contacts",
    category: "composio",
    section: "composio",
    badgeBg: "#FFFFFF",
    badgeFg: "#0078D4",
    glyph: "O",
  },
  {
    id: "teams",
    name: "Teams",
    description: "Chats, channels and meetings",
    category: "composio",
    section: "composio",
    badgeBg: "#FFFFFF",
    badgeFg: "#6264A7",
    glyph: "T",
  },
  {
    id: "hubspot",
    name: "HubSpot",
    description: "Contacts, companies, deals and tickets",
    category: "composio",
    section: "composio",
    badgeBg: "#FF5C35",
    badgeFg: "#FFFFFF",
    glyph: "HS",
  },
  {
    id: "salesforce",
    name: "Salesforce",
    description: "Accounts, leads and opportunities",
    category: "composio",
    section: "composio",
    badgeBg: "#FFFFFF",
    badgeFg: "#00A1E0",
    glyph: "SF",
  },
  {
    id: "asana",
    name: "Asana",
    description: "Tasks, projects and comments",
    category: "composio",
    section: "composio",
    badgeBg: "#FFFFFF",
    badgeFg: "#F06A6A",
    glyph: "AS",
  },
  {
    id: "zendesk",
    name: "Zendesk",
    description: "Tickets, users and help center articles",
    category: "composio",
    section: "composio",
    badgeBg: "#111827",
    badgeFg: "#FFFFFF",
    glyph: "ZD",
  },
  {
    id: "google-calendar",
    name: "Google Calendar",
    description: "Events, invites and free/busy slots",
    category: "composio",
    section: "composio",
    badgeBg: "#FFFFFF",
    badgeFg: "#4285F4",
    glyph: "GC",
  },
  {
    id: "jira",
    name: "Jira",
    description: "Issues, sprints and project boards",
    category: "composio",
    section: "composio",
    badgeBg: "#FFFFFF",
    badgeFg: "#0052CC",
    glyph: "JR",
  },
  {
    id: "confluence",
    name: "Confluence",
    description: "Spaces, pages and docs search",
    category: "composio",
    section: "composio",
    badgeBg: "#FFFFFF",
    badgeFg: "#0052CC",
    glyph: "CF",
  },
];

const CATEGORY_CHIPS: Array<{ id: BotAppCategory; label: string; hasCaret?: boolean }> = [
  { id: "all", label: "All" },
  { id: "coding", label: "Coding" },
  { id: "chat", label: "Chat" },
  { id: "monitoring", label: "Monitoring" },
  { id: "docs", label: "Docs and projects" },
  { id: "more", label: "More", hasCaret: true },
  { id: "composio", label: "Composio" },
  { id: "custom", label: "Custom" },
];

const storageKey = (botId: string) => `terminalx.bots.apps.v1:${botId}`;

export function readBotConnectedApps(botId: string): BotConnectedAppsState {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return { appIds: [], custom: [] };
    }
    const raw = window.localStorage.getItem(storageKey(botId));
    if (!raw) return { appIds: [], custom: [] };
    const parsed = JSON.parse(raw) as Partial<BotConnectedAppsState>;
    return {
      appIds: Array.isArray(parsed.appIds) ? parsed.appIds.filter((x): x is string => typeof x === "string") : [],
      custom: Array.isArray(parsed.custom)
        ? parsed.custom.filter(
            (x): x is CustomBotApp =>
              Boolean(x) && typeof x.id === "string" && typeof x.name === "string" && typeof x.url === "string",
          )
        : [],
    };
  } catch {
    return { appIds: [], custom: [] };
  }
}

export function writeBotConnectedApps(botId: string, state: BotConnectedAppsState): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(storageKey(botId), JSON.stringify(state));
  } catch {
    // Ignore storage quota / private mode errors.
  }
}

function readComposioKey(): string {
  try {
    if (typeof window === "undefined" || !window.localStorage) return "";
    return window.localStorage.getItem(COMPOSIO_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function saveComposioKey(key: string): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(COMPOSIO_STORAGE_KEY, key.trim());
  } catch {
    // Ignore storage errors.
  }
}

function resolveAppUrl(item: BotAppCatalogItem, value?: string): string {
  if (!item.mcpUrl) return "";
  if (!item.variable) return item.mcpUrl;
  const cleaned = (value ?? "").trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  return item.mcpUrl.replace(`{${item.variable.key}}`, cleaned || item.variable.default);
}

function normUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").toLowerCase();
}

function sanitizeServerName(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "custom-mcp";
}

function isUrlPatternMatch(item: BotAppCatalogItem, target: string): boolean {
  if (!item.mcpUrl) return false;
  if (!item.variable) return normUrl(target) === normUrl(item.mcpUrl);
  if ("choices" in item.variable) {
    return item.variable.choices.some((choice) => normUrl(resolveAppUrl(item, choice.value)) === normUrl(target));
  }
  const suffix = item.mcpUrl.split(`{${item.variable.key}}`)[1] ?? "";
  return suffix ? normUrl(target).endsWith(normUrl(suffix)) : false;
}

export function AppGlyphTile({
  item,
  size = "md",
  added = false,
  badge,
}: {
  item: Pick<BotAppCatalogItem, "id" | "name" | "badgeBg" | "badgeFg" | "glyph">;
  size?: "xs" | "sm" | "md" | "lg";
  added?: boolean;
  badge?: "added" | "done" | "failed" | "waiting";
}) {
  return (
    <BotAppLogo
      id={item.id}
      name={item.name}
      fallbackGlyph={item.glyph}
      fallbackBg={item.badgeBg}
      fallbackFg={item.badgeFg}
      size={size}
      added={added}
      badge={badge}
    />
  );
}

type ModalView =
  | { kind: "catalog" }
  | { kind: "added" }
  | { kind: "variable"; item: BotAppCatalogItem }
  | { kind: "adding"; item: BotAppCatalogItem; url: string }
  | { kind: "signing"; item: BotAppCatalogItem; mcpKey: string; url: string }
  | { kind: "done"; item: BotAppCatalogItem; note?: string }
  | { kind: "failed"; item: BotAppCatalogItem; mcpKey?: string; url?: string; error: string }
  | { kind: "customForm" }
  | { kind: "customSigning"; server: CustomBotApp; mcpKey: string }
  | { kind: "customDone"; server: CustomBotApp }
  | { kind: "customFailed"; server: CustomBotApp; mcpKey?: string; error: string }
  | { kind: "composioKey"; item: BotAppCatalogItem }
  | { kind: "manageApp"; item: BotAppCatalogItem }
  | { kind: "manageCustom"; server: CustomBotApp };

/**
 * "Add apps to <bot>" modal:
 * - Wide catalog dialog with crisp brand SVG logos, green added checkmarks, and "N added >" pill
 * - Compact centered step cards when adding an app:
 *   URL site/region picker (Datadog/Intercom/GitLab) -> Adding… -> Finish in your browser (real PKCE OAuth via `mcp.signIn`) -> Done / Failed
 * - Only marks OAuth apps added once browser sign-in completes!
 * - Native Google OAuth (`googlePluginAuth`), Linear/GitHub integration checks, Composio key step, and Custom "Add by URL".
 */
export function AddBotAppsModal({
  open,
  botName,
  state,
  onChange,
  onClose,
  initialAppId = null,
  initialCustomId = null,
}: {
  open: boolean;
  botName: string;
  state: BotConnectedAppsState;
  onChange: (next: BotConnectedAppsState) => void;
  onClose: () => void;
  initialAppId?: string | null;
  initialCustomId?: string | null;
}) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<BotAppCategory>("all");
  const [showAllComposio, setShowAllComposio] = useState(false);

  // Variable form state (Datadog site / Intercom region / GitLab host)
  const [variableValue, setVariableValue] = useState("");

  // Custom Add by URL form state
  const [customName, setCustomName] = useState("");
  const [customUrl, setCustomUrl] = useState("");
  const [customAuth, setCustomAuth] = useState<McpAuth>("oauth");
  const [customToken, setCustomToken] = useState("");

  // Modal step / view state
  const [view, setView] = useState<ModalView>({ kind: "catalog" });
  const [mcpServers, setMcpServers] = useState<McpServerRow[]>([]);
  const [mcpStatuses, setMcpStatuses] = useState<Record<string, McpStatus | "checking">>({});
  const [googleAccounts, setGoogleAccounts] = useState<GooglePluginAccount[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [tokenInput, setTokenInput] = useState("");
  const [composioKeyInput, setComposioKeyInput] = useState("");

  // Track latest sign-in attempt so stale callbacks after Back/Close are ignored.
  const attemptRef = useRef(0);
  const stateRef = useRef(state);
  stateRef.current = state;

  const refreshMcp = useCallback(async () => {
    try {
      const listing = await mcp.list();
      if (listing?.servers) setMcpServers(listing.servers);
    } catch {
      // Non-Tauri / unit-test environments without MCP backend degrade gracefully.
    }
  }, []);

  const refreshGoogle = useCallback(async () => {
    try {
      const accounts = await googlePluginAuth.list();
      if (Array.isArray(accounts)) setGoogleAccounts(accounts);
    } catch {
      // Ignore outside desktop runtime.
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    attemptRef.current += 1;
    setQuery("");
    setCategory("all");
    setShowAllComposio(false);
    setVariableValue("");
    setCustomName("");
    setCustomUrl("");
    setCustomAuth("oauth");
    setCustomToken("");
    setActionError(null);
    setActionNotice(null);
    setTokenInput("");
    setComposioKeyInput("");
    if (initialAppId) {
      const found = BOT_APPS_CATALOG.find((item) => item.id === initialAppId);
      setView(found ? { kind: "manageApp", item: found } : { kind: "catalog" });
    } else if (initialCustomId) {
      const found = state.custom.find((server) => server.id === initialCustomId);
      setView(found ? { kind: "manageCustom", server: found } : { kind: "catalog" });
    } else {
      setView({ kind: "catalog" });
    }
    void refreshMcp();
    void refreshGoogle();
  }, [open, initialAppId, initialCustomId, state.custom, refreshMcp, refreshGoogle]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (view.kind !== "catalog") {
          attemptRef.current += 1;
          setView({ kind: "catalog" });
          setActionError(null);
          setActionNotice(null);
        } else {
          onClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, view.kind]);

  const findMcpRow = useCallback(
    (item: BotAppCatalogItem): McpServerRow | null => {
      return (
        mcpServers.find(
          (row) =>
            row.name.toLowerCase() === item.id.toLowerCase() ||
            row.name.toLowerCase() === `composio-${item.id.toLowerCase()}` ||
            isUrlPatternMatch(item, row.target),
        ) ?? null
      );
    },
    [mcpServers],
  );

  const findCustomMcpRow = useCallback(
    (server: CustomBotApp): McpServerRow | null => {
      return (
        mcpServers.find(
          (row) =>
            (server.mcpKey && row.key === server.mcpKey) ||
            normUrl(row.target) === normUrl(server.url) ||
            row.name.toLowerCase() === sanitizeServerName(server.name),
        ) ?? null
      );
    },
    [mcpServers],
  );

  const checkServer = useCallback(async (key: string) => {
    setMcpStatuses((prev) => ({ ...prev, [key]: "checking" }));
    try {
      const status = await mcp.check(key);
      setMcpStatuses((prev) => ({ ...prev, [key]: status }));
    } catch (cause) {
      setMcpStatuses((prev) => ({ ...prev, [key]: { state: "unreachable", detail: errorMessage(cause) } }));
    }
  }, []);

  const markAppAdded = useCallback(
    (id: string) => {
      const cur = stateRef.current;
      if (cur.appIds.includes(id)) return;
      onChange({ ...cur, appIds: [...cur.appIds, id] });
    },
    [onChange],
  );

  const markAppRemoved = useCallback(
    (id: string) => {
      const cur = stateRef.current;
      onChange({ ...cur, appIds: cur.appIds.filter((entry) => entry !== id) });
    },
    [onChange],
  );

  const markCustomAdded = useCallback(
    (server: CustomBotApp) => {
      const cur = stateRef.current;
      const filtered = cur.custom.filter((entry) => entry.id !== server.id && normUrl(entry.url) !== normUrl(server.url));
      onChange({ ...cur, custom: [...filtered, server] });
    },
    [onChange],
  );

  /**
   * Launch real PKCE OAuth sign-in in the user's browser for a saved MCP server.
   * `BotAppUrlStep`: shows "Finish in your browser", waits for the loopback callback,
   * and ONLY marks the app added once sign-in succeeds!
   */
  const startMcpBrowserSignIn = useCallback(
    async (item: BotAppCatalogItem, mcpKey: string, url: string) => {
      const myAttempt = ++attemptRef.current;
      setView({ kind: "signing", item, mcpKey, url });
      try {
        const listing = await mcp.signIn(mcpKey);
        if (attemptRef.current !== myAttempt) return;
        if (listing?.servers) setMcpServers(listing.servers);
        markAppAdded(item.id);
        void checkServer(mcpKey);
        setView({ kind: "done", item });
      } catch (cause) {
        if (attemptRef.current !== myAttempt) return;
        setView({
          kind: "failed",
          item,
          mcpKey,
          url,
          error: errorMessage(cause),
        });
      }
    },
    [checkServer, markAppAdded],
  );

  /**
   * Save an MCP catalog app to TerminalX's native MCP backend, then immediately kick off
   * browser OAuth sign-in when `mcpAuth === "oauth"`.
   */
  const executeAddMcpApp = useCallback(
    async (item: BotAppCatalogItem, url: string) => {
      const myAttempt = ++attemptRef.current;
      setView({ kind: "adding", item, url });
      try {
        const existing = findMcpRow(item);
        let row = existing;

        // If already saved AND already signed in (or no auth required), attach immediately.
        if (row && (item.mcpAuth === "none" || row.hasSecret)) {
          if (attemptRef.current !== myAttempt) return;
          markAppAdded(item.id);
          void checkServer(row.key);
          setView({ kind: "done", item });
          return;
        }

        if (!row) {
          const listing = await mcp.save({
            name: item.id,
            target: url,
            auth: item.mcpAuth ?? "oauth",
            headerNames: [],
            agents: { claudeCode: true, codex: true },
            secret: {},
          });
          if (attemptRef.current !== myAttempt) return;
          if (listing?.servers) {
            setMcpServers(listing.servers);
            row =
              listing.servers.find(
                (entry) =>
                  entry.name.toLowerCase() === item.id.toLowerCase() ||
                  normUrl(entry.target) === normUrl(url),
              ) ?? null;
          }
        }

        if (!row) {
          setView({
            kind: "failed",
            item,
            url,
            error: "Could not register this MCP server on your computer.",
          });
          return;
        }

        if ((item.mcpAuth ?? "oauth") === "oauth") {
          await startMcpBrowserSignIn(item, row.key, url);
          return;
        }

        // No-auth MCP server (e.g. Context7): mark added & show done.
        markAppAdded(item.id);
        void checkServer(row.key);
        setView({ kind: "done", item });
      } catch (cause) {
        if (attemptRef.current !== myAttempt) return;
        setView({
          kind: "failed",
          item,
          url,
          error: errorMessage(cause),
        });
      }
    },
    [checkServer, findMcpRow, markAppAdded, startMcpBrowserSignIn],
  );

  const handleAddApp = async (item: BotAppCatalogItem) => {
    setActionError(null);
    setActionNotice(null);

    // 1. Google: uses native RFC 8252 loopback OAuth (`googlePluginAuth`).
    if (item.id === "google") {
      if (googleAccounts.length > 0) {
        markAppAdded(item.id);
        setView({
          kind: "done",
          item,
          note: `Signed in as ${googleAccounts[0].email}.`,
        });
        return;
      }
      const myAttempt = ++attemptRef.current;
      setView({ kind: "signing", item, mcpKey: "google-oauth", url: "" });
      try {
        const accounts = await googlePluginAuth.signIn(GOOGLE_BOT_SCOPES);
        if (attemptRef.current !== myAttempt) return;
        await refreshGoogle();
        markAppAdded(item.id);
        const signedEmail = Array.isArray(accounts) ? accounts[0]?.email : undefined;
        setView({
          kind: "done",
          item,
          note: signedEmail ? `Signed in as ${signedEmail}.` : undefined,
        });
      } catch (cause) {
        if (attemptRef.current !== myAttempt) return;
        setView({
          kind: "failed",
          item,
          error: errorMessage(cause),
        });
      }
      return;
    }

    // 2. GitHub: check native GitHub integration status first.
    if (item.id === "github") {
      setBusyId(item.id);
      try {
        const status = await gh.connectionStatus();
        if (status?.state === "connected") {
          markAppAdded(item.id);
          setView({
            kind: "done",
            item,
            note: status.account ? `Connected as @${status.account}.` : "Connected via GitHub.",
          });
          return;
        }
      } catch {
        // Fall through to Manage/Setup step.
      } finally {
        setBusyId(null);
      }
      setView({ kind: "manageApp", item });
      return;
    }

    // 3. Linear: try native Linear OAuth or MCP OAuth.
    if (item.id === "linear") {
      setBusyId(item.id);
      try {
        const status = await issues.linearStatus();
        if (status?.connected) {
          markAppAdded(item.id);
          setView({
            kind: "done",
            item,
            note: status.workspace ? `Connected to ${status.workspace}.` : "Connected to Linear.",
          });
          return;
        }
      } catch {
        // Fall through to Linear MCP OAuth.
      } finally {
        setBusyId(null);
      }
      // Start real Linear MCP browser OAuth sign-in!
      await executeAddMcpApp(item, resolveAppUrl(item));
      return;
    }

    // 4. Composio apps: ask for Composio API key first if not saved yet.
    if (item.section === "composio") {
      const key = readComposioKey();
      if (!key) {
        setComposioKeyInput("");
        setView({ kind: "composioKey", item });
        return;
      }
      await connectComposioWithKey(item, key);
      return;
    }

    // 5. Direct vendor MCP apps (Neon, Cloudflare, Supabase, Vercel, Netlify, Datadog, Intercom, GitLab, Sentry, etc.)
    if (item.mcpUrl) {
      if (item.variable) {
        setVariableValue(
          "choices" in item.variable ? item.variable.default : "",
        );
        setView({ kind: "variable", item });
        return;
      }
      await executeAddMcpApp(item, resolveAppUrl(item));
      return;
    }

    // 6. Native chat channels without remote MCP (Slack, Telegram, Feishu / Lark)
    setView({ kind: "manageApp", item });
  };

  const connectComposioWithKey = async (item: BotAppCatalogItem, key: string) => {
    const myAttempt = ++attemptRef.current;
    const url = `https://mcp.composio.dev/composio/server/${item.id}`;
    setView({ kind: "adding", item, url });
    try {
      const listing = await mcp.save({
        name: `composio-${item.id}`,
        target: url,
        auth: "headers",
        headerNames: ["x-api-key"],
        agents: { claudeCode: true, codex: true },
        secret: { headerValues: [key] },
      });
      if (attemptRef.current !== myAttempt) return;
      if (listing?.servers) setMcpServers(listing.servers);
      markAppAdded(item.id);
      setView({ kind: "done", item });
    } catch (cause) {
      if (attemptRef.current !== myAttempt) return;
      setView({
        kind: "failed",
        item,
        url,
        error: errorMessage(cause),
      });
    }
  };

  const handleSaveComposioStep = async (item: BotAppCatalogItem) => {
    const trimmed = composioKeyInput.trim();
    if (!trimmed) return;
    saveComposioKey(trimmed);
    setComposioKeyInput("");
    await connectComposioWithKey(item, trimmed);
  };

  const handleRemoveApp = async (item: BotAppCatalogItem, explicitKey?: string) => {
    setBusyId(`remove:${item.id}`);
    setActionError(null);
    setActionNotice(null);
    try {
      const key = explicitKey ?? findMcpRow(item)?.key;
      if (key && key !== "google-oauth") {
        const listing = await mcp.remove(key);
        if (listing?.servers) setMcpServers(listing.servers);
      }
      markAppRemoved(item.id);
      setView({ kind: "catalog" });
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveBearerToken = async (item: BotAppCatalogItem, row: McpServerRow | null) => {
    const trimmed = tokenInput.trim();
    if (!trimmed || !item.mcpUrl) return;
    setBusyId(`token:${item.id}`);
    setActionError(null);
    setActionNotice(null);
    try {
      const listing = await mcp.save({
        key: row?.key,
        name: row?.name ?? item.id,
        target: row?.target ?? resolveAppUrl(item),
        auth: "bearer",
        headerNames: [],
        agents: { claudeCode: true, codex: true },
        secret: { token: trimmed },
      });
      if (listing?.servers) setMcpServers(listing.servers);
      markAppAdded(item.id);
      setTokenInput("");
      setActionNotice(`Saved credentials for ${item.name} in OS Keychain.`);
      const saved = listing?.servers.find((s) => s.name === (row?.name ?? item.id));
      if (saved) void checkServer(saved.key);
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleAddCustom = async () => {
    const trimmedUrl = customUrl.trim();
    if (!trimmedUrl) return;
    const displayName =
      customName.trim() ||
      (() => {
        try {
          return new URL(trimmedUrl).hostname;
        } catch {
          return "Custom MCP";
        }
      })();

    const myAttempt = ++attemptRef.current;
    const serverName = sanitizeServerName(displayName);
    setActionError(null);
    setBusyId("custom");

    try {
      const listing = await mcp.save({
        name: serverName,
        target: trimmedUrl,
        auth: customAuth,
        headerNames: [],
        agents: { claudeCode: true, codex: true },
        secret: customAuth === "bearer" && customToken.trim() ? { token: customToken.trim() } : {},
      });
      if (attemptRef.current !== myAttempt) return;
      if (listing?.servers) setMcpServers(listing.servers);
      const saved = listing?.servers.find(
        (entry) => entry.name === serverName || normUrl(entry.target) === normUrl(trimmedUrl),
      );

      const newCustom: CustomBotApp = {
        id: `custom-${Date.now().toString(36)}`,
        name: displayName,
        url: trimmedUrl,
        auth: customAuth,
        mcpKey: saved?.key,
      };

      if (customAuth === "oauth" && saved) {
        setBusyId(null);
        setView({ kind: "customSigning", server: newCustom, mcpKey: saved.key });
        try {
          const signedListing = await mcp.signIn(saved.key);
          if (attemptRef.current !== myAttempt) return;
          if (signedListing?.servers) setMcpServers(signedListing.servers);
          markCustomAdded(newCustom);
          void checkServer(saved.key);
          setView({ kind: "customDone", server: newCustom });
        } catch (cause) {
          if (attemptRef.current !== myAttempt) return;
          setView({
            kind: "customFailed",
            server: newCustom,
            mcpKey: saved.key,
            error: errorMessage(cause),
          });
        }
        return;
      }

      markCustomAdded(newCustom);
      if (saved) void checkServer(saved.key);
      setView({ kind: "customDone", server: newCustom });
    } catch (cause) {
      if (attemptRef.current !== myAttempt) return;
      setActionError(errorMessage(cause));
    } finally {
      setBusyId(null);
    }
  };

  const handleRemoveCustom = async (server: CustomBotApp, explicitKey?: string) => {
    setBusyId(`remove-custom:${server.id}`);
    setActionError(null);
    try {
      const key = explicitKey ?? findCustomMcpRow(server)?.key;
      if (key) {
        const listing = await mcp.remove(key);
        if (listing?.servers) setMcpServers(listing.servers);
      }
      onChange({ ...stateRef.current, custom: stateRef.current.custom.filter((c) => c.id !== server.id) });
      setView({ kind: "catalog" });
    } catch (cause) {
      setActionError(errorMessage(cause));
    } finally {
      setBusyId(null);
    }
  };

  const isAppAdded = useCallback(
    (item: BotAppCatalogItem): boolean => {
      const row = findMcpRow(item);
      if (item.id === "google") {
        return state.appIds.includes(item.id) || googleAccounts.length > 0;
      }
      if (row) {
        // For OAuth MCP servers, only show as added once actually signed in (`hasSecret`)
        // or explicitly recorded in bot state.
        if (row.auth === "oauth") {
          return row.hasSecret || state.appIds.includes(item.id);
        }
        return true;
      }
      return state.appIds.includes(item.id);
    },
    [state.appIds, findMcpRow, googleAccounts.length],
  );

  const addedDirectItems = useMemo(
    () => BOT_APPS_CATALOG.filter((item) => isAppAdded(item)),
    [isAppAdded],
  );

  const totalAddedCount = addedDirectItems.length + state.custom.length;

  const { directItems, composioItems, showDirect, showComposio, showCustom } = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const matchesQuery = (item: BotAppCatalogItem) =>
      !needle ||
      item.name.toLowerCase().includes(needle) ||
      item.description.toLowerCase().includes(needle) ||
      item.id.toLowerCase().includes(needle);

    const direct = BOT_APPS_CATALOG.filter((item) => {
      if (item.section !== "direct") return false;
      if (!matchesQuery(item)) return false;
      if (category === "all") return true;
      return item.category === category;
    });

    const composio = BOT_APPS_CATALOG.filter((item) => {
      if (item.section !== "composio") return false;
      if (!matchesQuery(item)) return false;
      if (category === "all" || category === "composio") return true;
      return false;
    });

    return {
      directItems: direct,
      composioItems: showAllComposio || needle || category === "composio" ? composio : composio.slice(0, 6),
      showDirect: category !== "composio" && category !== "custom" && direct.length > 0,
      showComposio: (category === "all" || category === "composio") && composio.length > 0,
      showCustom: category === "all" || category === "custom",
    };
  }, [query, category, showAllComposio]);

  if (!open) return null;

  const isCompactStep = view.kind !== "catalog" && view.kind !== "added";

  const backToCatalog = () => {
    attemptRef.current += 1;
    setView({ kind: "catalog" });
    setActionError(null);
    setActionNotice(null);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label={`Add apps to ${botName}`}
      data-testid="add-bot-apps-modal"
      data-step={isCompactStep}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          attemptRef.current += 1;
          onClose();
        }
      }}
    >
      <div
        className={cn(
          "flex w-full flex-col overflow-hidden rounded-2xl border border-hairline-strong bg-background shadow-2xl transition-[max-width] duration-150",
          isCompactStep
            ? "max-w-[460px] max-h-[86vh]"
            : "h-[min(700px,calc(100vh-4rem))] max-w-[920px]",
        )}
      >
        {/* ==================== STEP: URL VARIABLE (Datadog site / Intercom region / GitLab host) ==================== */}
        {view.kind === "variable" && view.item.variable && (
          <>
            <StepHeader onBack={backToCatalog} onClose={onClose} />
            <form
              className="flex flex-col gap-4 px-6 pt-1 pb-6"
              onSubmit={(event) => {
                event.preventDefault();
                const targetUrl = resolveAppUrl(view.item, variableValue);
                void executeAddMcpApp(view.item, targetUrl);
              }}
            >
              <StepHeading
                logo={<AppGlyphTile item={view.item} size="lg" />}
                title={`Add ${view.item.name}`}
                line={view.item.description}
              />

              <div className="flex flex-col gap-2">
                <label className="text-xs font-medium text-foreground">
                  {view.item.variable.label}
                </label>

                {"choices" in view.item.variable ? (
                  <div className="grid grid-cols-2 gap-1.5">
                    {view.item.variable.choices.map((choice) => {
                      const picked = (variableValue || view.item.variable!.default) === choice.value;
                      return (
                        <button
                          key={choice.value}
                          type="button"
                          onClick={() => setVariableValue(choice.value)}
                          className={cn(
                            "flex items-center justify-between rounded-xl border px-3 py-2 text-left transition-colors",
                            picked
                              ? "border-foreground/50 bg-veil-strong text-foreground"
                              : "border-hairline bg-card/50 text-muted-foreground hover:border-hairline-strong hover:text-foreground",
                          )}
                        >
                          <span className="min-w-0">
                            <span className="block text-xs font-semibold text-foreground">{choice.name}</span>
                            <span className="block truncate text-2xs text-muted-foreground">{choice.place}</span>
                          </span>
                          {picked && <Check className="size-3.5 shrink-0 text-foreground" />}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <>
                    <input
                      type="text"
                      autoFocus
                      value={variableValue}
                      onChange={(event) => setVariableValue(event.target.value)}
                      placeholder={view.item.variable.placeholder}
                      className="h-9.5 w-full rounded-lg border border-hairline-strong bg-well px-3 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
                    />
                    <p className="text-2xs text-muted-foreground">{view.item.variable.hint}</p>
                  </>
                )}
              </div>

              <div className="mt-1 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={backToCatalog}
                  className="inline-flex h-8.5 items-center rounded-lg px-3 text-xs font-medium text-muted-foreground hover:bg-veil hover:text-foreground"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="inline-flex h-8.5 items-center gap-1.5 rounded-lg bg-foreground px-4 text-xs font-medium text-background transition-colors hover:bg-foreground/90"
                >
                  Continue
                </button>
              </div>
            </form>
          </>
        )}

        {/* ==================== STEP: ADDING (Saving MCP server) ==================== */}
        {view.kind === "adding" && (
          <>
            <StepHeader onBack={backToCatalog} onClose={onClose} />
            <StepOutcome
              logo={<AppGlyphTile item={view.item} size="lg" badge="waiting" />}
              title={`Adding ${view.item.name}…`}
              line="Registering connector on this computer."
              actions={null}
            />
          </>
        )}

        {/* ==================== STEP: SIGNING IN (Finish in your browser) ==================== */}
        {view.kind === "signing" && (
          <>
            <StepHeader onBack={backToCatalog} onClose={onClose} />
            <StepOutcome
              logo={<AppGlyphTile item={view.item} size="lg" badge="waiting" />}
              title="Finish in your browser"
              line={
                <span className="inline-flex items-center justify-center gap-1.5">
                  <ProcessingMark size={14} tone="current" decorative />
                  <span>Sign in to {view.item.name} and allow access.</span>
                </span>
              }
              actions={
                <>
                  <button
                    type="button"
                    onClick={() => {
                      attemptRef.current += 1;
                      onClose();
                    }}
                    className="inline-flex h-8.5 items-center rounded-lg px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-veil hover:text-foreground"
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (view.item.id === "google") {
                        void handleAddApp(view.item);
                      } else {
                        void startMcpBrowserSignIn(view.item, view.mcpKey, view.url);
                      }
                    }}
                    className="inline-flex h-8.5 items-center gap-1.5 rounded-lg border border-hairline-strong bg-card px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-veil-strong"
                    data-testid="bot-app-open-page-again"
                  >
                    <ExternalLink className="size-3.5" />
                    <span>Open page again</span>
                  </button>
                </>
              }
              footer={
                view.item.id !== "google" ? (
                  <button
                    type="button"
                    onClick={() => {
                      attemptRef.current += 1;
                      setView({ kind: "manageApp", item: view.item });
                    }}
                    className="text-2xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                  >
                    Use a Bearer token instead
                  </button>
                ) : undefined
              }
            />
          </>
        )}

        {/* ==================== STEP: DONE ==================== */}
        {view.kind === "done" && (
          <>
            <StepHeader onClose={onClose} />
            <StepOutcome
              logo={<AppGlyphTile item={view.item} size="lg" badge="done" />}
              title={`${view.item.name} is on ${botName}`}
              line={view.note ?? `${botName} can use its tools from its next turn.`}
              actions={
                <>
                  <button
                    type="button"
                    onClick={backToCatalog}
                    className="inline-flex h-8.5 items-center rounded-lg px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-veil hover:text-foreground"
                  >
                    Add another
                  </button>
                  <button
                    type="button"
                    onClick={onClose}
                    className="inline-flex h-8.5 items-center rounded-lg bg-foreground px-4 text-xs font-medium text-background transition-colors hover:bg-foreground/90"
                    data-testid="bot-app-done-button"
                  >
                    Done
                  </button>
                </>
              }
            />
          </>
        )}

        {/* ==================== STEP: FAILED ==================== */}
        {view.kind === "failed" && (
          <>
            <StepHeader onBack={backToCatalog} onClose={onClose} />
            <StepOutcome
              logo={<AppGlyphTile item={view.item} size="lg" badge="failed" />}
              title={`Couldn’t sign in to ${view.item.name}`}
              line={view.error}
              actions={
                <>
                  <button
                    type="button"
                    onClick={onClose}
                    className="inline-flex h-8.5 items-center rounded-lg px-3 text-xs font-medium text-muted-foreground transition-colors hover:bg-veil hover:text-foreground"
                  >
                    Close
                  </button>
                  {view.mcpKey && (
                    <button
                      type="button"
                      disabled={busyId === `remove:${view.item.id}`}
                      onClick={() => void handleRemoveApp(view.item, view.mcpKey)}
                      className="inline-flex h-8.5 items-center rounded-lg border border-hairline-strong px-3 text-xs font-medium text-muted-foreground transition-colors hover:border-destructive/40 hover:text-destructive"
                    >
                      Remove {view.item.name}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      if (view.item.id === "google") {
                        void handleAddApp(view.item);
                      } else if (view.mcpKey && view.url) {
                        void startMcpBrowserSignIn(view.item, view.mcpKey, view.url);
                      } else if (view.url) {
                        void executeAddMcpApp(view.item, view.url);
                      } else {
                        void handleAddApp(view.item);
                      }
                    }}
                    className="inline-flex h-8.5 items-center rounded-lg bg-foreground px-4 text-xs font-medium text-background transition-colors hover:bg-foreground/90"
                    data-testid="bot-app-retry-button"
                  >
                    Try again
                  </button>
                </>
              }
              footer={
                view.item.id === "google" ? (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      openSettingRow("general.settingsFile");
                    }}
                    className="text-2xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                  >
                    Configure Google OAuth client in Settings › Bots
                  </button>
                ) : view.item.mcpUrl ? (
                  <button
                    type="button"
                    onClick={() => setView({ kind: "manageApp", item: view.item })}
                    className="text-2xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                  >
                    Configure with Bearer token instead
                  </button>
                ) : undefined
              }
            />
          </>
        )}

        {/* ==================== STEP: COMPOSIO ACCOUNT KEY ==================== */}
        {view.kind === "composioKey" && (
          <>
            <StepHeader onBack={backToCatalog} onClose={onClose} />
            <form
              className="flex flex-col gap-4 px-6 pt-1 pb-6"
              onSubmit={(event) => {
                event.preventDefault();
                void handleSaveComposioStep(view.item);
              }}
            >
              <StepHeading
                logo={<BotAppLogo id="composio" size="lg" />}
                title="Connect your Composio account"
                line={`Once, for all your bots. Then ${botName} can use ${view.item.name}.`}
              />

              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between">
                  <label htmlFor="composio-step-key" className="text-xs font-medium text-foreground">
                    Composio API key
                  </label>
                  <button
                    type="button"
                    onClick={() => void openExternalWebUrl("https://app.composio.dev/settings")}
                    className="inline-flex items-center gap-1 text-2xs font-medium text-muted-foreground hover:text-foreground"
                  >
                    Get a key <ExternalLink className="size-3" />
                  </button>
                </div>
                <input
                  id="composio-step-key"
                  type="password"
                  autoFocus
                  autoComplete="off"
                  spellCheck={false}
                  value={composioKeyInput}
                  onChange={(event) => setComposioKeyInput(event.target.value)}
                  placeholder="Paste your key"
                  className="h-9.5 w-full rounded-lg border border-hairline-strong bg-well px-3 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
                />
                <p className="text-2xs text-muted-foreground">
                  Stored on this computer; bots never see it. Composio holds your app sign-ins.
                </p>
              </div>

              <div className="mt-1 flex justify-end">
                <button
                  type="submit"
                  disabled={!composioKeyInput.trim()}
                  className="inline-flex h-8.5 items-center rounded-lg bg-foreground px-4 text-xs font-medium text-background transition-colors hover:bg-foreground/90 disabled:opacity-40"
                >
                  Add key and continue
                </button>
              </div>
            </form>
          </>
        )}

        {/* ==================== STEP: CUSTOM ADD BY URL FORM ==================== */}
        {view.kind === "customForm" && (
          <>
            <StepHeader onBack={backToCatalog} onClose={onClose} />
            <form
              className="flex flex-col gap-4 px-6 pt-1 pb-6"
              onSubmit={(event) => {
                event.preventDefault();
                void handleAddCustom();
              }}
            >
              <StepHeading
                logo={<BotAppLogo id="custom" size="lg" />}
                title="Add an app by URL"
                line={`Any MCP server ${botName} should use`}
              />

              {actionError && (
                <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                  {actionError}
                </p>
              )}

              <div className="flex flex-col gap-2.5">
                <input
                  type="text"
                  autoFocus
                  value={customName}
                  onChange={(event) => setCustomName(event.target.value)}
                  placeholder="App name (e.g. Internal Docs)"
                  aria-label="Custom MCP app name"
                  className="h-9.5 w-full rounded-lg border border-hairline-strong bg-well px-3 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
                />
                <input
                  type="url"
                  required
                  value={customUrl}
                  onChange={(event) => setCustomUrl(event.target.value)}
                  placeholder="https://mcp.example.com/mcp"
                  aria-label="Custom MCP server URL"
                  className="h-9.5 w-full rounded-lg border border-hairline-strong bg-well px-3 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
                />
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <span className="text-2xs font-medium text-muted-foreground">Authentication:</span>
                  {(["oauth", "none", "bearer"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setCustomAuth(mode)}
                      className={cn(
                        "rounded-full border px-2.5 py-1 text-2xs font-medium transition-colors",
                        customAuth === mode
                          ? "border-foreground/50 bg-foreground text-background"
                          : "border-hairline bg-well text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {mode === "oauth" ? "OAuth (Browser)" : mode === "none" ? "None" : "Bearer token"}
                    </button>
                  ))}
                </div>
                {customAuth === "bearer" && (
                  <input
                    type="password"
                    value={customToken}
                    onChange={(event) => setCustomToken(event.target.value)}
                    placeholder="Bearer token (stored in OS Keychain)"
                    aria-label="Custom MCP Bearer token"
                    className="h-9.5 w-full rounded-lg border border-hairline-strong bg-well px-3 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
                  />
                )}
              </div>

              <div className="mt-1 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={backToCatalog}
                  className="inline-flex h-8.5 items-center rounded-lg px-3 text-xs font-medium text-muted-foreground hover:bg-veil hover:text-foreground"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!customUrl.trim() || busyId === "custom"}
                  className="inline-flex h-8.5 items-center gap-1.5 rounded-lg bg-foreground px-4 text-xs font-medium text-background transition-colors hover:bg-foreground/90 disabled:opacity-40"
                >
                  {busyId === "custom" && <ProcessingMark size={14} tone="current" decorative />}
                  {customAuth === "oauth" ? "Add & sign in" : "Add server"}
                </button>
              </div>
            </form>
          </>
        )}

        {/* ==================== STEP: CUSTOM SIGNING / DONE / FAILED ==================== */}
        {view.kind === "customSigning" && (
          <>
            <StepHeader onBack={backToCatalog} onClose={onClose} />
            <StepOutcome
              logo={<BotAppLogo id="custom" name={view.server.name} size="lg" badge="waiting" />}
              title="Finish in your browser"
              line={
                <span className="inline-flex items-center justify-center gap-1.5">
                  <ProcessingMark size={14} tone="current" decorative />
                  <span>Sign in to {view.server.name} and allow access.</span>
                </span>
              }
              actions={
                <>
                  <button
                    type="button"
                    onClick={() => {
                      attemptRef.current += 1;
                      onClose();
                    }}
                    className="inline-flex h-8.5 items-center rounded-lg px-3 text-xs font-medium text-muted-foreground hover:bg-veil hover:text-foreground"
                  >
                    Close
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      const myAttempt = ++attemptRef.current;
                      try {
                        const signed = await mcp.signIn(view.mcpKey);
                        if (attemptRef.current !== myAttempt) return;
                        if (signed?.servers) setMcpServers(signed.servers);
                        markCustomAdded(view.server);
                        setView({ kind: "customDone", server: view.server });
                      } catch (cause) {
                        if (attemptRef.current !== myAttempt) return;
                        setView({
                          kind: "customFailed",
                          server: view.server,
                          mcpKey: view.mcpKey,
                          error: errorMessage(cause),
                        });
                      }
                    }}
                    className="inline-flex h-8.5 items-center gap-1.5 rounded-lg border border-hairline-strong bg-card px-3.5 text-xs font-medium text-foreground hover:bg-veil-strong"
                  >
                    <ExternalLink className="size-3.5" />
                    <span>Open page again</span>
                  </button>
                </>
              }
            />
          </>
        )}

        {view.kind === "customDone" && (
          <>
            <StepHeader onClose={onClose} />
            <StepOutcome
              logo={<BotAppLogo id="custom" name={view.server.name} size="lg" badge="done" />}
              title={`${view.server.name} is on ${botName}`}
              line={`${botName} can use its tools from its next turn.`}
              actions={
                <button
                  type="button"
                  onClick={onClose}
                  className="inline-flex h-8.5 items-center rounded-lg bg-foreground px-4 text-xs font-medium text-background hover:bg-foreground/90"
                >
                  Done
                </button>
              }
            />
          </>
        )}

        {view.kind === "customFailed" && (
          <>
            <StepHeader onBack={backToCatalog} onClose={onClose} />
            <StepOutcome
              logo={<BotAppLogo id="custom" name={view.server.name} size="lg" badge="failed" />}
              title={`Couldn’t sign in to ${view.server.name}`}
              line={view.error}
              actions={
                <>
                  <button
                    type="button"
                    onClick={onClose}
                    className="inline-flex h-8.5 items-center rounded-lg px-3 text-xs font-medium text-muted-foreground hover:bg-veil hover:text-foreground"
                  >
                    Close
                  </button>
                  {view.mcpKey && (
                    <button
                      type="button"
                      onClick={() => void handleRemoveCustom(view.server, view.mcpKey)}
                      className="inline-flex h-8.5 items-center rounded-lg border border-hairline-strong px-3 text-xs font-medium text-muted-foreground hover:border-destructive/40 hover:text-destructive"
                    >
                      Remove
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={async () => {
                      if (!view.mcpKey) {
                        setView({ kind: "customForm" });
                        return;
                      }
                      const myAttempt = ++attemptRef.current;
                      setView({ kind: "customSigning", server: view.server, mcpKey: view.mcpKey });
                      try {
                        const signed = await mcp.signIn(view.mcpKey);
                        if (attemptRef.current !== myAttempt) return;
                        if (signed?.servers) setMcpServers(signed.servers);
                        markCustomAdded(view.server);
                        setView({ kind: "customDone", server: view.server });
                      } catch (cause) {
                        if (attemptRef.current !== myAttempt) return;
                        setView({
                          kind: "customFailed",
                          server: view.server,
                          mcpKey: view.mcpKey,
                          error: errorMessage(cause),
                        });
                      }
                    }}
                    className="inline-flex h-8.5 items-center rounded-lg bg-foreground px-4 text-xs font-medium text-background hover:bg-foreground/90"
                  >
                    Try again
                  </button>
                </>
              }
            />
          </>
        )}

        {/* ==================== STEP: MANAGE APP ==================== */}
        {view.kind === "manageApp" && (() => {
          const item = view.item;
          const row = findMcpRow(item);
          const status = row ? mcpStatuses[row.key] : undefined;
          const added = isAppAdded(item);
          return (
            <>
              <StepHeader onBack={backToCatalog} onClose={onClose} />
              <div className="flex flex-col gap-4 overflow-y-auto px-6 pt-1 pb-6 scrollbar-thin">
                <StepHeading
                  logo={<AppGlyphTile item={item} size="lg" added={added} />}
                  title={item.name}
                  line={item.description}
                />

                {actionError && (
                  <p role="alert" className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                    {actionError}
                  </p>
                )}
                {actionNotice && !actionError && (
                  <p role="status" className="rounded-lg bg-add/10 px-3 py-2 text-xs text-add">
                    {actionNotice}
                  </p>
                )}

                {item.mcpUrl && (
                  <div className="rounded-xl border border-hairline bg-card/55 p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-2xs font-medium text-muted-foreground">MCP Server</span>
                      {row && (
                        <span className="inline-flex items-center gap-1.5 text-2xs font-medium text-foreground">
                          {status === "checking" ? (
                            <>
                              <ProcessingMark size={12} tone="current" decorative /> Checking…
                            </>
                          ) : status && status.state === "connected" ? (
                            <>
                              <CheckCircle2 className="size-3 text-[#22C55E]" /> Connected
                            </>
                          ) : status && status.state === "needsSignIn" ? (
                            <span className="text-warning">Needs sign-in</span>
                          ) : row.hasSecret ? (
                            <>
                              <CheckCircle2 className="size-3 text-[#22C55E]" /> Signed in
                            </>
                          ) : (
                            <span className="text-muted-foreground">
                              {row.auth === "none" ? "Ready" : "Not signed in"}
                            </span>
                          )}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 truncate font-mono text-2xs text-foreground/85">
                      {row?.target ?? resolveAppUrl(item)}
                    </p>

                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      {(item.mcpAuth ?? "oauth") === "oauth" && (
                        <button
                          type="button"
                          onClick={() => {
                            if (row) {
                              void startMcpBrowserSignIn(item, row.key, row.target);
                            } else {
                              void executeAddMcpApp(item, resolveAppUrl(item));
                            }
                          }}
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background transition-colors hover:bg-foreground/90"
                          data-testid={`bot-app-oauth-signin-${item.id}`}
                        >
                          <ExternalLink className="size-3" />
                          <span>{row?.hasSecret ? "Re-authenticate" : "Sign in in browser"}</span>
                        </button>
                      )}
                      {row && (
                        <button
                          type="button"
                          onClick={() => void checkServer(row.key)}
                          disabled={status === "checking"}
                          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-hairline-strong px-3 text-xs font-medium text-foreground transition-colors hover:bg-veil-strong disabled:opacity-50"
                        >
                          <RefreshCw className="size-3" />
                          <span>Test</span>
                        </button>
                      )}
                    </div>

                    {/* Optional Bearer token override */}
                    {item.mcpAuth !== "none" && (
                      <div className="mt-3 flex flex-col gap-1.5 border-t border-hairline pt-3">
                        <label className="text-2xs font-medium text-muted-foreground">
                          Or connect with API key / Bearer token
                        </label>
                        <div className="flex items-center gap-2">
                          <input
                            type="password"
                            value={tokenInput}
                            onChange={(event) => setTokenInput(event.target.value)}
                            placeholder="Paste API key or Bearer token"
                            className="h-8.5 min-w-0 flex-1 rounded-lg border border-hairline-strong bg-well px-2.5 text-xs text-foreground outline-none placeholder:text-faint focus:border-ring/60"
                          />
                          <button
                            type="button"
                            disabled={!tokenInput.trim() || busyId === `token:${item.id}`}
                            onClick={() => void handleSaveBearerToken(item, row)}
                            className="inline-flex h-8.5 shrink-0 items-center rounded-lg border border-hairline-strong bg-card px-3 text-xs font-medium text-foreground hover:bg-veil-strong disabled:opacity-40"
                          >
                            Save
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {item.id === "google" && (
                  <div className="rounded-xl border border-hairline bg-card/55 p-3.5">
                    <p className="text-xs font-medium text-foreground">Google account</p>
                    <p className="mt-0.5 text-2xs text-muted-foreground">
                      {googleAccounts.length > 0
                        ? `Connected: ${googleAccounts.map((a) => a.email).join(", ")}`
                        : "Connect Gmail, Calendar and Drive locally via Google OAuth."}
                    </p>
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleAddApp(item)}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background hover:bg-foreground/90"
                      >
                        <ExternalLink className="size-3" />
                        <span>{googleAccounts.length > 0 ? "Add another account" : "Sign in with Google"}</span>
                      </button>
                    </div>
                  </div>
                )}

                {item.settingsRow && (
                  <div className="flex items-center justify-between gap-3 rounded-xl border border-hairline bg-card/55 p-3.5">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-foreground">{item.name} integration</p>
                      <p className="mt-0.5 text-2xs text-muted-foreground">
                        Manage your {item.name} account and permissions in TerminalX Settings.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        openSettingRow(item.settingsRow!);
                      }}
                      className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-hairline-strong px-3 text-xs font-medium text-foreground hover:bg-veil-strong"
                    >
                      Open settings <ChevronRight className="size-3" />
                    </button>
                  </div>
                )}

                {!item.mcpUrl && !item.settingsRow && item.id !== "google" && item.section !== "composio" && (
                  <div className="rounded-xl border border-hairline bg-card/55 p-3.5">
                    <p className="text-xs font-medium text-foreground">{item.name} channel</p>
                    <p className="mt-0.5 text-2xs text-muted-foreground">
                      Connect {item.name} from the bot&apos;s Connectors sidebar or Settings › Bots.
                    </p>
                  </div>
                )}

                {(added || row) && (
                  <div className="flex items-center justify-between border-t border-hairline pt-3">
                    <button
                      type="button"
                      disabled={busyId === `remove:${item.id}`}
                      onClick={() => void handleRemoveApp(item, row?.key)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-destructive transition-colors hover:bg-destructive/10 disabled:opacity-50"
                      data-testid={`bot-app-remove-${item.id}`}
                    >
                      <Trash2 className="size-3.5" />
                      <span>Remove from {botName}</span>
                    </button>
                    <button
                      type="button"
                      onClick={backToCatalog}
                      className="inline-flex h-8 items-center rounded-lg bg-foreground px-3.5 text-xs font-medium text-background hover:bg-foreground/90"
                    >
                      Done
                    </button>
                  </div>
                )}
              </div>
            </>
          );
        })()}

        {/* ==================== STEP: MANAGE CUSTOM SERVER ==================== */}
        {view.kind === "manageCustom" && (() => {
          const server = view.server;
          const row = findCustomMcpRow(server);
          const status = row ? mcpStatuses[row.key] : undefined;
          return (
            <>
              <StepHeader onBack={backToCatalog} onClose={onClose} />
              <div className="flex flex-col gap-4 px-6 pt-1 pb-6">
                <StepHeading
                  logo={<BotAppLogo id="custom" name={server.name} size="lg" added />}
                  title={server.name}
                  line={server.url}
                />

                {row && (
                  <div className="flex flex-wrap items-center gap-2">
                    {row.auth === "oauth" && (
                      <button
                        type="button"
                        onClick={async () => {
                          const myAttempt = ++attemptRef.current;
                          setView({ kind: "customSigning", server, mcpKey: row.key });
                          try {
                            const signed = await mcp.signIn(row.key);
                            if (attemptRef.current !== myAttempt) return;
                            if (signed?.servers) setMcpServers(signed.servers);
                            setView({ kind: "customDone", server });
                          } catch (cause) {
                            if (attemptRef.current !== myAttempt) return;
                            setView({
                              kind: "customFailed",
                              server,
                              mcpKey: row.key,
                              error: errorMessage(cause),
                            });
                          }
                        }}
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-foreground px-3 text-xs font-medium text-background hover:bg-foreground/90"
                      >
                        <ExternalLink className="size-3" />
                        <span>{row.hasSecret ? "Re-authenticate" : "Sign in in browser"}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void checkServer(row.key)}
                      disabled={status === "checking"}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-hairline-strong px-3 text-xs font-medium text-foreground hover:bg-veil-strong disabled:opacity-50"
                    >
                      <RefreshCw className="size-3" />
                      <span>{status === "checking" ? "Checking…" : "Test connection"}</span>
                    </button>
                  </div>
                )}

                <div className="flex items-center justify-between border-t border-hairline pt-3">
                  <button
                    type="button"
                    disabled={busyId === `remove-custom:${server.id}`}
                    onClick={() => void handleRemoveCustom(server, row?.key)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium text-destructive hover:bg-destructive/10"
                  >
                    <Trash2 className="size-3.5" />
                    <span>Remove</span>
                  </button>
                  <button
                    type="button"
                    onClick={backToCatalog}
                    className="inline-flex h-8 items-center rounded-lg bg-foreground px-3.5 text-xs font-medium text-background hover:bg-foreground/90"
                  >
                    Done
                  </button>
                </div>
              </div>
            </>
          );
        })()}

        {/* ==================== CATALOG & ADDED LIST VIEWS ==================== */}
        {(view.kind === "catalog" || view.kind === "added") && (
          <>
            {/* Header: "Add apps to <bot>" + top-right "[logo] N added >" + X */}
            <div className="flex items-center justify-between gap-3 px-5 pt-4 pb-3">
              <div className="flex min-w-0 items-center gap-2">
                {view.kind === "added" && (
                  <button
                    type="button"
                    onClick={() => setView({ kind: "catalog" })}
                    aria-label="Back to all apps"
                    className="grid size-7 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-veil hover:text-foreground"
                  >
                    <ArrowLeft className="size-4" />
                  </button>
                )}
                <h2 className="truncate text-base font-semibold tracking-tight text-foreground">
                  {view.kind === "added" ? `Added to ${botName}` : `Add apps to ${botName}`}
                </h2>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                {totalAddedCount > 0 && view.kind === "catalog" && (
                  <button
                    type="button"
                    onClick={() => setView({ kind: "added" })}
                    className="inline-flex h-8 items-center gap-2 rounded-lg px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-veil"
                    data-testid="bot-apps-added-pill"
                  >
                    <span className="flex items-center -space-x-1">
                      {addedDirectItems.slice(0, 3).map((item) => (
                        <AppGlyphTile key={item.id} item={item} size="xs" />
                      ))}
                      {addedDirectItems.length === 0 && state.custom.length > 0 && (
                        <BotAppLogo id="custom" size="xs" />
                      )}
                    </span>
                    <span className="tabular-nums">{totalAddedCount} added</span>
                    <ChevronRight className="size-3.5 text-muted-foreground" />
                  </button>
                )}
                <button
                  type="button"
                  aria-label="Close"
                  onClick={onClose}
                  className="grid size-8 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-veil hover:text-foreground"
                >
                  <X className="size-4" />
                </button>
              </div>
            </div>

            {view.kind === "added" ? (
              <div className="flex-1 overflow-y-auto px-5 pb-6 scrollbar-thin" data-testid="bot-apps-added-view">
                {totalAddedCount === 0 ? (
                  <div className="py-12 text-center">
                    <p className="text-sm font-medium text-foreground">No apps added yet</p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      Pick an app from the catalog to connect it to {botName}.
                    </p>
                  </div>
                ) : (
                  <div className="divide-y divide-hairline overflow-hidden rounded-xl border border-hairline bg-card/45">
                    {addedDirectItems.map((item) => (
                      <div key={item.id} className="flex items-center justify-between gap-3 px-4 py-3">
                        <div className="flex min-w-0 items-center gap-3">
                          <AppGlyphTile item={item} size="md" added />
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-foreground">{item.name}</p>
                            <p className="truncate text-xs text-muted-foreground">{item.description}</p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setView({ kind: "manageApp", item })}
                          className="inline-flex h-8 shrink-0 items-center rounded-full border border-hairline-strong bg-veil-strong px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-veil"
                        >
                          Manage
                        </button>
                      </div>
                    ))}
                    {state.custom.map((server) => (
                      <div key={server.id} className="flex items-center justify-between gap-3 px-4 py-3">
                        <div className="flex min-w-0 items-center gap-3">
                          <BotAppLogo id="custom" name={server.name} size="md" added />
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-foreground">{server.name}</p>
                            <p className="truncate text-xs text-muted-foreground">{server.url}</p>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setView({ kind: "manageCustom", server })}
                          className="inline-flex h-8 shrink-0 items-center rounded-full border border-hairline-strong bg-veil-strong px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-veil"
                        >
                          Manage
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <>
                {/* Search bar + "+ Add by URL" button */}
                <div className="flex items-center gap-2.5 px-5 pb-3">
                  <div className="relative flex-1">
                    <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                    <input
                      type="text"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder="Search apps"
                      aria-label="Search apps"
                      className="h-10 w-full rounded-xl border border-hairline-strong bg-card/70 pr-3 pl-9.5 text-sm text-foreground outline-none placeholder:text-faint focus:border-ring/60"
                      data-testid="add-bot-apps-search"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setActionError(null);
                      setCustomName("");
                      setCustomUrl("");
                      setCustomAuth("oauth");
                      setCustomToken("");
                      setView({ kind: "customForm" });
                    }}
                    className="inline-flex h-10 shrink-0 items-center gap-1.5 rounded-xl border border-hairline-strong bg-card/65 px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-veil-strong"
                    data-testid="add-bot-apps-by-url"
                  >
                    <Plus className="size-3.5" /> Add by URL
                  </button>
                </div>

                {/* Category filter chips */}
                <div className="flex flex-wrap items-center gap-1.5 px-5 pb-3.5">
                  {CATEGORY_CHIPS.map((chip) => {
                    const active = category === chip.id;
                    return (
                      <button
                        key={chip.id}
                        type="button"
                        onClick={() => setCategory(chip.id)}
                        className={cn(
                          "inline-flex h-8 items-center gap-1 rounded-full px-3.5 text-xs font-medium transition-colors",
                          active
                            ? "bg-foreground text-background"
                            : "bg-card/80 text-muted-foreground hover:bg-veil-strong hover:text-foreground",
                        )}
                        data-testid={`bot-apps-chip-${chip.id}`}
                      >
                        <span>{chip.label}</span>
                        {chip.hasCaret && <ChevronDown className="size-3" />}
                      </button>
                    );
                  })}
                </div>

                {/* Scrollable catalog body */}
                <div className="flex-1 overflow-y-auto px-5 pb-6 scrollbar-thin">
                  {showDirect && (
                    <section className="mb-6">
                      <p className="mb-3 text-xs font-medium text-muted-foreground">
                        Apps <span className="ml-1 tabular-nums text-faint">{directItems.length}</span>
                      </p>
                      <div className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
                        {directItems.map((item) => {
                          const added = isAppAdded(item);
                          return (
                            <AppRow
                              key={item.id}
                              item={item}
                              added={added}
                              busy={busyId === item.id}
                              onAction={() => {
                                if (added) {
                                  setActionError(null);
                                  setActionNotice(null);
                                  setView({ kind: "manageApp", item });
                                } else {
                                  void handleAddApp(item);
                                }
                              }}
                            />
                          );
                        })}
                      </div>
                    </section>
                  )}

                  {showComposio && (
                    <section className="mb-6">
                      <div className="mb-3 flex items-baseline justify-between gap-2">
                        <div>
                          <p className="text-xs font-semibold text-foreground">With Composio</p>
                          <p className="mt-0.5 text-2xs text-muted-foreground">
                            Signs in through your Composio account.
                          </p>
                        </div>
                        {!showAllComposio && !query.trim() && category !== "composio" && (
                          <button
                            type="button"
                            onClick={() => setShowAllComposio(true)}
                            className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                          >
                            Show more
                          </button>
                        )}
                      </div>
                      <div className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
                        {composioItems.map((item) => {
                          const added = isAppAdded(item);
                          return (
                            <AppRow
                              key={item.id}
                              item={item}
                              added={added}
                              busy={busyId === item.id}
                              onAction={() => {
                                if (added) {
                                  setActionError(null);
                                  setActionNotice(null);
                                  setView({ kind: "manageApp", item });
                                } else {
                                  void handleAddApp(item);
                                }
                              }}
                            />
                          );
                        })}
                      </div>
                    </section>
                  )}

                  {showCustom && (
                    <section>
                      <p className="mb-3 text-xs font-semibold text-foreground">Custom</p>
                      <div className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
                        <div className="flex items-center justify-between gap-3 py-1">
                          <div className="flex min-w-0 items-center gap-3">
                            <span className="grid size-10 shrink-0 place-items-center rounded-xl border border-hairline bg-card text-muted-foreground">
                              <Link2 className="size-4" />
                            </span>
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium text-foreground">Add by URL</p>
                              <p className="truncate text-xs text-muted-foreground">Any MCP server</p>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setActionError(null);
                              setView({ kind: "customForm" });
                            }}
                            className="inline-flex h-8 shrink-0 items-center rounded-full border border-hairline-strong bg-card/70 px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-veil-strong"
                          >
                            Add
                          </button>
                        </div>

                        {state.custom.map((server) => (
                          <div key={server.id} className="flex items-center justify-between gap-3 py-1">
                            <div className="flex min-w-0 items-center gap-3">
                              <BotAppLogo id="custom" name={server.name} size="md" added />
                              <div className="min-w-0">
                                <p className="truncate text-sm font-medium text-foreground">{server.name}</p>
                                <p className="truncate text-xs text-muted-foreground">{server.url}</p>
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => setView({ kind: "manageCustom", server })}
                              className="inline-flex h-8 shrink-0 items-center rounded-full border border-hairline-strong bg-veil-strong px-3.5 text-xs font-medium text-foreground transition-colors hover:bg-veil"
                            >
                              Manage
                            </button>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {!showDirect && !showComposio && !showCustom && (
                    <p className="py-12 text-center text-xs text-muted-foreground">
                      No matching apps for &ldquo;{query.trim()}&rdquo;.
                    </p>
                  )}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function StepHeader({ onBack, onClose }: { onBack?: () => void; onClose: () => void }) {
  return (
    <div className="flex items-center justify-between gap-2 px-3 pt-3">
      {onBack ? (
        <button
          type="button"
          onClick={onBack}
          className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-veil hover:text-foreground"
        >
          <ArrowLeft className="size-3.5" />
          <span>Back</span>
        </button>
      ) : (
        <span />
      )}
      <button
        type="button"
        aria-label="Close"
        onClick={onClose}
        className="grid size-7 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-veil hover:text-foreground"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}

function StepHeading({
  logo,
  title,
  line,
}: {
  logo: React.ReactNode;
  title: string;
  line: React.ReactNode;
}) {
  return (
    <div className="mt-1 flex items-center gap-3">
      {logo}
      <div className="min-w-0">
        <p className="truncate text-sm font-semibold text-foreground" title={title}>
          {title}
        </p>
        <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">{line}</p>
      </div>
    </div>
  );
}

function StepOutcome({
  logo,
  title,
  line,
  actions,
  footer,
}: {
  logo: React.ReactNode;
  title: string;
  line: React.ReactNode;
  actions: React.ReactNode;
  footer?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center px-6 pt-3 pb-6 text-center">
      {logo}
      <p className="mt-3.5 max-w-full truncate text-sm font-semibold text-foreground" title={title}>
        {title}
      </p>
      {line && (
        <div className="mt-1.5 max-w-[340px] text-xs leading-relaxed break-words text-muted-foreground">
          {line}
        </div>
      )}
      {actions && <div className="mt-4 flex flex-wrap items-center justify-center gap-2">{actions}</div>}
      {footer && <div className="mt-3.5">{footer}</div>}
    </div>
  );
}

function AppRow({
  item,
  added,
  busy,
  onAction,
}: {
  item: BotAppCatalogItem;
  added: boolean;
  busy?: boolean;
  onAction: () => void;
}) {
  return (
    <div className="flex items-center justify-between gap-3 py-1" data-testid={`bot-app-row-${item.id}`}>
      <div className="flex min-w-0 items-center gap-3">
        <AppGlyphTile item={item} size="md" added={added} />
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-foreground">{item.name}</p>
          <p className="truncate text-xs text-muted-foreground">{item.description}</p>
        </div>
      </div>
      <button
        type="button"
        disabled={busy}
        onClick={onAction}
        className={cn(
          "inline-flex h-8 shrink-0 items-center gap-1 rounded-full border px-3.5 text-xs font-medium transition-colors disabled:opacity-50",
          added
            ? "border-hairline-strong bg-veil-strong text-foreground hover:bg-veil"
            : "border-hairline-strong bg-card/70 text-foreground hover:bg-veil-strong",
        )}
        data-testid={`bot-app-toggle-${item.id}`}
      >
        {busy ? (
          <ProcessingMark size={12} tone="current" decorative />
        ) : added ? (
          <span>Manage</span>
        ) : (
          <span>Add</span>
        )}
      </button>
    </div>
  );
}
