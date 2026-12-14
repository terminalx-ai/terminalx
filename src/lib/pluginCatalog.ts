import { type RecommendedServer } from "@/lib/mcpServers";
import { buildDefaultOverviewDoc, PLUGIN_ENRICHMENT } from "@/lib/pluginEnrichment";

/**
 * Marketplace catalog for the Plugins page. Currently enabled for Google Workspace,
 * Build with Google, Design, Creative & Media, and Science; other shelves remain
 * commented out below until their integrations are ready to enable.
 */

/*
import { RECOMMENDED } from "@/lib/mcpServers";
const MCP_BY_NAME: Record<string, RecommendedServer> = Object.fromEntries(
  RECOMMENDED.map((server) => [server.name, server]),
);
*/

export interface PluginCommand {
  command: string;
  description: string;
  tokens: number;
}

export interface PluginRuleSpec {
  name: string;
  trigger?: string;
  description: string;
  tokens: number;
}

export interface PluginAgentSpec {
  name: string;
  description: string;
  tokens?: number;
}

export interface PluginUiPluginSpec {
  name: string;
  description: string;
}

export interface PluginHookSpec {
  name: string;
  event: string;
  command: string;
}

export interface PluginDocSection {
  heading: string;
  body: string;
  variant?: "default" | "warning" | "tip" | "note";
}

export interface PluginMcpTool {
  name: string;
  description: string;
  tokens?: number;
}

export interface PluginMcpServerSpec {
  name: string;
  url: string;
  domain: string;
  authBadge?: "OAUTH" | "BEARER" | "NONE";
  noSignInNeeded?: boolean;
  tokens: number;
  tools: readonly PluginMcpTool[];
}

export interface PluginSkillTableRow {
  skill: string;
  description: string;
}

export interface PluginResourceLink {
  label: string;
  url: string;
  kind?: "github" | "link";
}

export interface PluginOverviewDoc {
  heading: string;
  lead: string;
  heroLogo?: boolean;
  sections?: readonly PluginDocSection[];
  skillsTable?: readonly PluginSkillTableRow[];
  commandRefTable?: readonly { command: string; description: string }[];
  mcpServerSummary?: string;
  prerequisites?: string;
  examplePrompts?: readonly string[];
  resources?: readonly PluginResourceLink[];
  footerNote?: string;
}

export interface PluginAuthConfig {
  /** Shared provider key (e.g. `google`) so signing in once covers all Google Workspace plugins. */
  providerId: string;
  /** Display provider label shown on the Accounts card (e.g. `google`). */
  providerLabel: string;
  /** Auth badge shown next to the provider label. */
  authType: "OAUTH" | "BEARER" | "NONE";
  /** Tool/CLI label (e.g. `gdocs (CLI)`). */
  usedFor: string;
  /** Allowed API domains that receive credentials. */
  domains: readonly string[];
  /** OAuth scopes requested for this plugin. */
  scopes: readonly string[];
  /** Browser sign-in URL opened so the user can choose or add a different account. */
  signInUrl: string;
}

export interface PluginApiKeySpec {
  /** Shared provider identifier stored in OS Keychain (e.g. `ncbi`, `openalex`, `openfda`). */
  providerId: string;
  /** Display label shown at the top-left of the Accounts card (e.g. `ncbi`). */
  label: string;
  /** Short benefit summary (e.g. "Raises NCBI rate limits from 3 to 10 requests per second."). */
  summary: string;
  /** Step-by-step instructions to obtain an API key from the provider. */
  instructions: string;
  /** Official external page where the user creates/copies an API key. */
  getKeyUrl: string;
  /** Domains this credential is restricted to. */
  domains: readonly string[];
  /** Optional environment variable name associated with this key. */
  envVar?: string;
}

const GOOGLE_SIGN_IN_URL = "https://accounts.google.com/AccountChooser";

export interface CatalogItem {
  /** Stable unique key within the catalog. */
  name: string;
  /** Short breadcrumb & slash-command slug (e.g. `gdocs`, `gsheets`). */
  slug?: string;
  title: string;
  description: string;
  /** Longer overview copy shown on the in-page detail view. */
  overview?: string;
  /** Structured rich documentation shown on the Overview tab (skills table, MCP server, prerequisites, resources). */
  overviewDoc?: PluginOverviewDoc;
  /** Example prompts shown in the rounded prompt card on the detail view. */
  prompts?: readonly string[];
  /** Slash commands / skills provided by this plugin. */
  commands?: readonly PluginCommand[];
  /** Specialist subagents bundled with this plugin. */
  agents?: readonly PluginAgentSpec[];
  /** Always-on or model-decided rules bundled with this plugin. */
  rules?: readonly PluginRuleSpec[];
  /** Sidecar / UI panel plugins bundled with this plugin. */
  uiPlugins?: readonly PluginUiPluginSpec[];
  /** Lifecycle hooks bundled with this plugin (e.g. SessionStart, PreToolUse). */
  hooks?: readonly PluginHookSpec[];
  /** Omit example prompt card when the upstream plugin defines no suggested prompts. */
  noPrompts?: boolean;
  /** Omit Overview README body above Commands/Agents/Rules when the upstream plugin has none. */
  noOverviewDoc?: boolean;
  /** MCP server descriptors & tool breakdowns shown on Overview, Accounts, and MCP tabs. */
  mcpServers?: readonly PluginMcpServerSpec[];
  /** Permissions shown in the Permissions sub-tab. */
  permissions?: readonly string[];
  /** Account / OAuth configuration shown in the Accounts sub-tab and triggered on Add. */
  auth?: PluginAuthConfig;
  /** Optional API-key service providers configured in the Accounts tab (stored in OS Keychain). */
  apiKeys?: readonly PluginApiKeySpec[];
  version?: string;
  /** Developer / publisher name shown in the detail footer. */
  developer?: string;
  /** Optional external link for the developer name (e.g. Firebase ↗). */
  developerUrl?: string;
  websiteUrl?: string;
  repositoryUrl?: string;
  icon: string;
  tint: string;
  /** Publisher or ecosystem label shown in plugin details. */
  provider: string;
  /** Short capability tags shown in the detail view and matched by search. */
  capabilities: readonly string[];
  /** Official MCP server preset when this integration connects over MCP. */
  mcp?: RecommendedServer;
}

export interface CatalogCategory {
  id: string;
  title: string;
  subtitle: string;
  /** How many items show before "See more"; the rest stay folded. */
  preview: number;
  items: readonly CatalogItem[];
}

export interface FeaturedPlugin extends CatalogItem {
  /** Icons shown in the decorative cluster on the featured card. */
  cluster: readonly { icon: string; tint: string }[];
}

export interface ResolvedPluginDetail {
  slug: string;
  overview: string;
  overviewDoc: PluginOverviewDoc | null;
  prompts: readonly string[];
  commands: readonly PluginCommand[];
  agents: readonly PluginAgentSpec[];
  rules: readonly PluginRuleSpec[];
  uiPlugins: readonly PluginUiPluginSpec[];
  hooks: readonly PluginHookSpec[];
  mcpServers: readonly PluginMcpServerSpec[];
  skillTokens: number;
  ruleTokens: number;
  mcpTokens: number;
  totalTokens: number;
  version: string;
  developer: string | null;
  developerUrl: string | null;
  websiteUrl: string | null;
  repositoryUrl: string | null;
  permissions: readonly string[];
  hasDeclaredPermissions: boolean;
  auth: PluginAuthConfig | null;
  apiKeys: readonly PluginApiKeySpec[];
}

export const CONTEXT_TOKEN_BUDGET = 20_000;

function extractDomain(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** Fill in rich detail fields for any catalog item so every plugin opens a complete in-page view. */
export function resolvePluginDetail(item: CatalogItem): ResolvedPluginDetail {
  const extra = PLUGIN_ENRICHMENT[item.name];
  const slug = item.slug ?? item.name;
  const overview = item.overview ?? `${item.description} Connect ${item.title} directly to your coding agent to inspect context, run workflows, and automate routine tasks.`;
  const noPrompts = item.noPrompts ?? extra?.noPrompts ?? false;
  const prompts = noPrompts
    ? []
    : (item.prompts ?? extra?.prompts ?? [
        `Inspect recent activity and open items in ${item.title}`,
        `Summarize the latest updates from ${item.title} for this project`,
        `Use ${item.title} to draft and organize next steps`,
      ]);
  const commands: readonly PluginCommand[] = item.commands ?? extra?.commands ?? [
    {
      command: `/${slug}`,
      description: `${item.description} Use when working with ${item.title} workflows, context, or integrations.`,
      tokens: 180,
    },
  ];
  const agents: readonly PluginAgentSpec[] = item.agents ?? extra?.agents ?? [];
  const rules: readonly PluginRuleSpec[] = item.rules ?? extra?.rules ?? [];
  const uiPlugins: readonly PluginUiPluginSpec[] = item.uiPlugins ?? extra?.uiPlugins ?? [];
  const hooks: readonly PluginHookSpec[] = item.hooks ?? extra?.hooks ?? [];
  const apiKeys: readonly PluginApiKeySpec[] = item.apiKeys ?? extra?.apiKeys ?? [];
  const mcpServers: readonly PluginMcpServerSpec[] = item.mcpServers ?? extra?.mcpServers ?? (item.mcp
    ? [
        {
          name: item.mcp.name,
          url: item.mcp.target,
          domain: extractDomain(item.mcp.target),
          authBadge: item.mcp.auth === "oauth" ? "OAUTH" : item.mcp.auth === "none" ? "NONE" : "BEARER",
          noSignInNeeded: item.mcp.auth === "none",
          tokens: 0,
          tools: [],
        },
      ]
    : []);
  const skillTokens = commands.reduce((sum, entry) => sum + entry.tokens, 0);
  const ruleTokens = rules.reduce((sum, entry) => sum + entry.tokens, 0);
  const mcpTokens = mcpServers.reduce((sum, entry) => sum + entry.tokens, 0);
  const totalTokens = skillTokens + ruleTokens + mcpTokens;
  const permissions = item.permissions ?? [];
  const websiteUrl = item.websiteUrl ?? extra?.websiteUrl ?? null;
  const repositoryUrl = item.repositoryUrl ?? extra?.repositoryUrl ?? null;
  const noOverviewDoc = item.noOverviewDoc ?? extra?.noOverviewDoc ?? false;
  const overviewDoc = noOverviewDoc
    ? null
    : (item.overviewDoc ?? extra?.overviewDoc ?? buildDefaultOverviewDoc({
        title: item.title,
        description: item.description,
        overview,
        commands,
        mcpServers,
        prompts,
        websiteUrl,
        repositoryUrl,
      }));
  return {
    slug,
    overview,
    overviewDoc,
    prompts,
    commands,
    agents,
    rules,
    uiPlugins,
    hooks,
    mcpServers,
    skillTokens,
    ruleTokens,
    mcpTokens,
    totalTokens,
    version: item.version ?? extra?.version ?? "1.0.0",
    developer: item.developer ?? extra?.developer ?? item.provider,
    developerUrl: item.developerUrl ?? extra?.developerUrl ?? null,
    websiteUrl,
    repositoryUrl,
    permissions,
    hasDeclaredPermissions: permissions.length > 0,
    auth: item.auth ?? null,
    apiKeys,
  };
}

export const FEATURED: FeaturedPlugin | null = null;
/*
export const FEATURED: FeaturedPlugin = {
  name: "context7",
  slug: "context7",
  title: "Context7",
  description:
    "Up-to-date documentation lookup. Pull version-specific documentation and code examples directly from source repositories into your coding agent.",
  overview:
    "Fetch current, version-accurate library documentation and working code examples on demand so your agent never relies on outdated APIs.",
  prompts: [
    "Look up the latest React 19 useActionState docs with Context7",
    "Fetch current Tailwind CSS v4 theme configuration examples",
    "Check the latest breaking changes in Vitest before upgrading",
  ],
  commands: [
    {
      command: "/context7",
      description: "Resolve library identifiers and fetch up-to-date documentation snippets and code examples directly into context.",
      tokens: 216,
    },
  ],
  permissions: [
    "Query the Context7 documentation MCP endpoint",
    "Read version-specific API references and examples",
  ],
  version: "0.1.4",
  icon: "BookOpen",
  tint: "text-[#3ecf8e]",
  provider: "Upstash",
  capabilities: ["MCP server", "Documentation", "Code examples"],
  mcp: MCP_BY_NAME.context7,
  cluster: [
    { icon: "Flame", tint: "text-[#ff6b35]" },
    { icon: "BookOpen", tint: "text-[#3ecf8e]" },
    { icon: "Boxes", tint: "text-[#7d84f5]" },
    { icon: "NotebookText", tint: "text-foreground" },
    { icon: "Moon", tint: "text-[#a78bfa]" },
    { icon: "Sparkles", tint: "text-[#7a73ff]" },
  ],
};
*/

export const CATALOG: readonly CatalogCategory[] = [
  {
    id: "google-workspace",
    title: "Google Workspace",
    subtitle: "Connect to Google Workspace, including Docs, Sheets, Slides, Drive, Calendar, and Gmail.",
    preview: 6,
    items: [
      {
        name: "google-docs",
        slug: "gdocs",
        title: "Google Docs",
        description: "Read, draft, and edit docs.",
        overview:
          "Read and write your Google Docs. Summarize any doc from its link, draft proposals and announcements in a new doc, and reply to and resolve open comments.",
        prompts: [
          "Summarize this design doc and list the open questions",
          "Draft a launch announcement in a new doc from my notes",
          "Reply to the open comments on my doc and resolve them",
        ],
        commands: [
          {
            command: "/gdocs",
            description: "Read, create, edit, and manage Google Docs. Use when the user shares a docs.google.com URL, asks to summarize or extract content from a doc, or wants a doc drafted or edited.",
            tokens: 204,
          },
        ],
        permissions: [
          "Read, create, and edit your Google Docs documents",
          "Read, reply to, and resolve comments on shared docs",
          "Export Google Docs to Markdown or PDF",
        ],
        auth: {
          providerId: "google",
          providerLabel: "google",
          authType: "OAUTH",
          usedFor: "gdocs (CLI)",
          domains: ["docs.googleapis.com", "www.googleapis.com"],
          scopes: [
            "https://www.googleapis.com/auth/documents",
            "https://www.googleapis.com/auth/drive",
            "https://www.googleapis.com/auth/userinfo.email",
          ],
          signInUrl: GOOGLE_SIGN_IN_URL,
        },
        version: "0.0.10",
        icon: "FileText",
        tint: "text-[#4285f4]",
        provider: "Google Workspace",
        capabilities: ["Skills", "OAuth", "Documents"],
      },
      {
        name: "google-sheets",
        slug: "gsheets",
        title: "Google Sheets",
        description: "Read, write, and format spreadsheets.",
        overview:
          "Inspect ranges, write formulas, format tables, and summarize metrics across your Google Sheets spreadsheets.",
        prompts: [
          "Summarize Q4 revenue trends from this spreadsheet link",
          "Add a summary tab with formulas comparing planned vs actual spend",
          "Clean up duplicate rows and format currency columns in this sheet",
        ],
        commands: [
          {
            command: "/gsheets",
            description: "Read, write, analyze, and format Google Sheets spreadsheets and formulas.",
            tokens: 196,
          },
        ],
        permissions: [
          "Read and update cell ranges and formulas in Google Sheets",
          "Create new tabs and format sheet layouts",
        ],
        auth: {
          providerId: "google",
          providerLabel: "google",
          authType: "OAUTH",
          usedFor: "gsheets (CLI)",
          domains: ["sheets.googleapis.com", "www.googleapis.com"],
          scopes: [
            "https://www.googleapis.com/auth/spreadsheets",
            "https://www.googleapis.com/auth/drive",
            "https://www.googleapis.com/auth/userinfo.email",
          ],
          signInUrl: GOOGLE_SIGN_IN_URL,
        },
        version: "0.0.10",
        icon: "Sheet",
        tint: "text-[#34a853]",
        provider: "Google Workspace",
        capabilities: ["Skills", "OAuth", "Spreadsheets"],
      },
      {
        name: "google-slides",
        slug: "gslides",
        title: "Google Slides",
        description: "Read, edit, and export presentations.",
        overview:
          "Extract talking points from decks, draft structured slide outlines, update slide copy, and export presentations from Google Slides.",
        prompts: [
          "Summarize the key takeaways and speaker notes from this slide deck",
          "Create a 6-slide architecture review deck from my design notes",
          "Tighten the bullet points on slides 3 through 7",
        ],
        commands: [
          {
            command: "/gslides",
            description: "Read, create, edit, and export Google Slides presentations.",
            tokens: 188,
          },
        ],
        permissions: [
          "Read and edit slides, speaker notes, and layouts",
          "Create and export Google Slides presentations",
        ],
        auth: {
          providerId: "google",
          providerLabel: "google",
          authType: "OAUTH",
          usedFor: "gslides (CLI)",
          domains: ["slides.googleapis.com", "www.googleapis.com"],
          scopes: [
            "https://www.googleapis.com/auth/presentations",
            "https://www.googleapis.com/auth/drive",
            "https://www.googleapis.com/auth/userinfo.email",
          ],
          signInUrl: GOOGLE_SIGN_IN_URL,
        },
        version: "0.0.10",
        icon: "Presentation",
        tint: "text-[#fbbc04]",
        provider: "Google Workspace",
        capabilities: ["Skills", "OAuth", "Presentations"],
      },
      {
        name: "google-drive",
        slug: "gdrive",
        title: "Google Drive",
        description: "Search, upload, download, and share files.",
        overview:
          "Find documents across your Drive, organize folders, upload or download assets, and inspect file sharing permissions.",
        prompts: [
          "Find the latest roadmap docs modified this week in Drive",
          "Upload this release report to the Engineering Reviews folder",
          "List everyone with edit access on the Q3 launch folder",
        ],
        commands: [
          {
            command: "/gdrive",
            description: "Search, upload, download, organize, and share files in Google Drive.",
            tokens: 192,
          },
        ],
        permissions: [
          "Search and browse files and folders in Google Drive",
          "Upload, download, and manage sharing permissions",
        ],
        auth: {
          providerId: "google",
          providerLabel: "google",
          authType: "OAUTH",
          usedFor: "gdrive (CLI)",
          domains: ["www.googleapis.com"],
          scopes: [
            "https://www.googleapis.com/auth/drive",
            "https://www.googleapis.com/auth/userinfo.email",
          ],
          signInUrl: GOOGLE_SIGN_IN_URL,
        },
        version: "0.0.10",
        icon: "HardDrive",
        tint: "text-[#4285f4]",
        provider: "Google Workspace",
        capabilities: ["Skills", "OAuth", "Files"],
      },
      {
        name: "google-calendar",
        slug: "gcalendar",
        title: "Google Calendar",
        description: "Check availability, schedule events, and RSVP.",
        overview:
          "Check your upcoming schedule, find mutual open slots across teammates, create meetings with agendas, and respond to invites.",
        prompts: [
          "What meetings do I have tomorrow and what prep do they need?",
          "Find a 30-minute slot with the frontend team on Thursday afternoon",
          "RSVP yes to the design review and add the doc link to the agenda",
        ],
        commands: [
          {
            command: "/gcalendar",
            description: "Check calendar availability, schedule events, update agendas, and RSVP.",
            tokens: 184,
          },
        ],
        permissions: [
          "Read calendar events and free/busy availability",
          "Create, update, and RSVP to calendar invites",
        ],
        auth: {
          providerId: "google",
          providerLabel: "google",
          authType: "OAUTH",
          usedFor: "gcalendar (CLI)",
          domains: ["www.googleapis.com"],
          scopes: [
            "https://www.googleapis.com/auth/calendar",
            "https://www.googleapis.com/auth/userinfo.email",
          ],
          signInUrl: GOOGLE_SIGN_IN_URL,
        },
        version: "0.0.10",
        icon: "CalendarDays",
        tint: "text-[#4285f4]",
        provider: "Google Workspace",
        capabilities: ["Skills", "OAuth", "Scheduling"],
      },
      {
        name: "gmail",
        slug: "gmail",
        title: "Gmail",
        description: "Search, read, draft, and send emails in Gmail.",
        overview:
          "Search threads, summarize unread conversations, draft replies in your tone, and send follow-ups directly from Gmail.",
        prompts: [
          "Summarize unread emails from the release thread today",
          "Draft a concise follow-up email with the updated timeline",
          "Find the invoice attachments I received this month",
        ],
        commands: [
          {
            command: "/gmail",
            description: "Search, read, summarize, draft, and send emails in Gmail.",
            tokens: 210,
          },
        ],
        permissions: [
          "Search and read messages and threads in Gmail",
          "Create drafts and send messages when confirmed",
        ],
        auth: {
          providerId: "google",
          providerLabel: "google",
          authType: "OAUTH",
          usedFor: "gmail (CLI)",
          domains: ["gmail.googleapis.com", "www.googleapis.com"],
          scopes: [
            "https://www.googleapis.com/auth/gmail.modify",
            "https://www.googleapis.com/auth/gmail.compose",
            "https://www.googleapis.com/auth/userinfo.email",
          ],
          signInUrl: GOOGLE_SIGN_IN_URL,
        },
        version: "0.0.10",
        icon: "Mail",
        tint: "text-[#ea4335]",
        provider: "Google Workspace",
        capabilities: ["Skills", "OAuth", "Email"],
      },
    ],
  },
  {
    id: "build-with-google",
    title: "Build with Google",
    subtitle: "Build on Google's developer platforms, including Android, Chrome, Gemini, and Google Cloud.",
    preview: 6,
    items: [
      {
        name: "gemini-api",
        slug: "gemini-api",
        title: "Gemini API",
        description:
          "Build applications and shell workflows with the Gemini Interactions API, Decisions API, Live API, Genie 4 interactive worlds, and Gemini API CLI, including text, image, video, speech, and music generation, managed agents, and real-time multimodal streaming.",
        overview:
          "Equip your agent with current SDK patterns, CLI workflows, model identifiers, and live documentation lookup for building with the Gemini API.",
        overviewDoc: {
          heading: "Gemini API",
          lead: "Equip your agent with current SDK patterns, CLI workflows, model identifiers, and live documentation lookup for building with the [Gemini API](https://ai.google.dev/gemini-api/docs).",
          skillsTable: [
            {
              skill: "gemini-api-dev",
              description:
                "Build applications with the [Interactions API](https://ai.google.dev/gemini-api/docs/interactions) and [Decisions API](https://ai.google.dev/gemini-api/docs). Covers text generation, stateful multi-turn chat, streaming, function calling, structured output, calibrated decisions (`gemini-decision-1`), image generation, speech generation (TTS), Voice Design, Voice Replication, Voice Remixing, music generation, managed agents, Deep Research, and migrations from `generateContent`.",
            },
            {
              skill: "gemini-live-api-dev",
              description:
                "Build low-latency, bidirectional voice and video applications over WebSockets with the [Gemini Live API](https://ai.google.dev/gemini-api/docs/live). Covers real-time audio/video streaming, background reasoning (extended thinking), asynchronous non-blocking tool calls, real-time transcription, live speech translation, and session management.",
            },
            {
              skill: "gemini-omni-flash-api",
              description:
                "Generate and edit videos with Gemini Omni Flash using the Interactions API, including text-to-video, first-and-last-frame transitions, reference-guided generation, and video extensions.",
            },
            {
              skill: "genie-4-live-world",
              description:
                "Build real-time interactive 3D/video world generation and simulation apps with Genie 4 (`models/genie-4`) over `interactions.connect()` (WebRTC and WebSocket), including ephemeral auth tokens, `world_setup`, keyboard `user_action` controls, and mid-session prompt steering.",
            },
            {
              skill: "gemini-api-cli",
              description:
                "Call the Gemini API from the shell with the [gemini-api CLI](https://github.com/google-gemini/gemini-api-cli). Covers media generation (images, TTS, music, video), local file and YouTube analysis, audio and video transcription, Deep Research, and sandboxed agents.",
            },
          ],
          mcpServerSummary:
            "- `gemini-api-docs` (`https://gemini-api-docs-mcp.dev`): Provides `gemini_search_docs` and `gemini_get_doc` so your agent can search and read official Gemini API documentation directly without manual URL fetching.",
          prerequisites: [
            "1. API key: Set the `GEMINI_API_KEY` environment variable with a key from [Google AI Studio](https://aistudio.google.com/apikey).",
            "2. SDK installation:",
            "   - Python: `pip install -U google-genai`",
            "   - JavaScript / TypeScript: `npm install @google/genai`",
            "3. CLI installation *(optional, for shell workflows)*:",
            "   - `curl -fsSL https://raw.githubusercontent.com/google-gemini/gemini-api-cli/main/scripts/install.sh | bash`",
          ].join("\n"),
          examplePrompts: [
            "\"Build a stateful multi-turn chat script using the Interactions API and the latest models.\"",
            "\"Create a real-time voice agent using the Gemini Live API and non-blocking function calling.\"",
            "\"Generate multi-speaker dialogue audio using the latest Gemini TTS models and `speech_metadata` annotations.\"",
            "\"Use the `gemini-api` CLI to transcribe `./interview.mp4` to an SRT file and summarize the action items.\"",
            "\"Migrate `src/` from `client.models.generate_content` to `client.interactions.create`.\"",
          ],
          resources: [
            {
              label: "Gemini API Documentation in Google AI Studio",
              url: "https://ai.google.dev/gemini-api/docs",
              kind: "link",
            },
            {
              label: "Interactions API Guide",
              url: "https://ai.google.dev/gemini-api/docs/interactions",
              kind: "link",
            },
            {
              label: "GitHub Repository (google-gemini/gemini-skills)",
              url: "https://github.com/google-gemini/gemini-skills",
              kind: "github",
            },
          ],
        },
        prompts: [
          "Build a stateful multi-turn chat script using the Interactions API and the latest models",
          "Create a real-time voice agent using the Gemini Live API and non-blocking function calling",
          "Migrate my project from client.models.generate_content to the Interactions API",
        ],
        commands: [
          {
            command: "/gemini-api-cli",
            description:
              "Call the Gemini API from the shell with gemini-api. Use for media generation (images, TTS, music, video), file and YouTube analysis, audio/video transcription, Deep Research, and sandboxed agents.",
            tokens: 186,
          },
          {
            command: "/gemini-api-dev",
            description:
              "Use this skill when writing code that calls the Gemini API for text generation, multi-turn chat, multimodal understanding, image generation, video generation, speech/music generation, calibrated decisions, or migrating from generateContent.",
            tokens: 234,
          },
          {
            command: "/gemini-live-api-dev",
            description:
              "Use this skill when building real-time, bidirectional streaming applications with the Gemini Live API over WebSockets, covering VAD, extended thinking, async function calling, live transcription, and live translation.",
            tokens: 204,
          },
          {
            command: "/gemini-omni-flash-api",
            description:
              "Use this skill for generative video editing, text-to-video, image- and video-referenced video generation, first-and-last-frame transitions, and video extensions using Gemini Omni Flash.",
            tokens: 182,
          },
          {
            command: "/genie-4-live-world",
            description:
              "Use this skill when building real-time interactive world generation and simulation apps with Genie 4 (models/genie-4) over the Live Interactions API (interactions.connect() via WebRTC or WebSocket).",
            tokens: 192,
          },
        ],
        mcpServers: [
          {
            name: "gemini-api-docs",
            url: "https://gemini-api-docs-mcp.dev",
            domain: "gemini-api-docs-mcp.dev",
            authBadge: "OAUTH",
            noSignInNeeded: true,
            tokens: 899,
            tools: [
              {
                name: "gemini_search_docs",
                description:
                  "Search current upstream Google Gemini API and SDK documentation by query, language, API, or scope.",
                tokens: 512,
              },
              {
                name: "gemini_get_doc",
                description:
                  "Retrieve the full content of a Gemini API documentation page by its chunk_id.",
                tokens: 387,
              },
            ],
          },
        ],
        version: "2.9.0",
        developer: "Google",
        websiteUrl: "https://ai.google.dev/gemini-api/docs",
        repositoryUrl: "https://github.com/google-gemini/gemini-skills",
        icon: "Sparkles",
        tint: "text-[#4285f4]",
        provider: "Google",
        capabilities: ["Skills", "CLI", "Docs MCP", "Live API", "Genie 4"],
      },
      {
        name: "chrome-devtools",
        slug: "chrome-devtools",
        title: "Chrome DevTools",
        description: "Reliable automation, in-depth debugging, and performance analysis in Chrome using Chrome DevTools and Puppeteer",
        icon: "Monitor",
        tint: "text-[#4285f4]",
        provider: "Chrome DevTools Team",
        capabilities: ["Skills", "Browser", "Debugging"],
      },
      {
        name: "android-cli",
        slug: "Android CLI",
        title: "Android CLI",
        description: "Core tools and knowledge required to develop for Android.",
        icon: "Smartphone",
        tint: "text-[#3ddc84]",
        provider: "Android Developer Tools Team",
        capabilities: ["Skills", "UI Plugins", "CLI", "Mobile"],
      },
      {
        name: "firebase",
        slug: "Firebase",
        title: "Firebase",
        description: "Prototype, build & run modern apps that users love with Firebase's backend, AI, and operational infrastructure.",
        icon: "Flame",
        tint: "text-[#ffca28]",
        provider: "Firebase",
        capabilities: ["Skills", "Agents", "Rules", "Backend"],
      },
      {
        name: "robotics",
        slug: "robotics",
        title: "Robotics",
        description:
          "Robotics skills for any robot: 3D perception, collision-free motion planning, visual servoing, robot bring-up, sim2real, agent iteration, MuJoCo simulation, SimReady 3D asset authoring and physics auditing, and a live MuJoCo Studio 3D web sidecar.",
        icon: "Boxes",
        tint: "text-[#4285f4]",
        provider: "Google",
        capabilities: ["Skills", "Rules", "UI Plugins", "MuJoCo", "Sim2Real"],
      },
      {
        name: "google-antigravity-sdk",
        slug: "Google Antigravity SDK",
        title: "Google Antigravity SDK",
        description: "Using the Google Antigravity Python SDK to build AI agents",
        icon: "Sparkles",
        tint: "text-[#4285f4]",
        provider: "Google",
        capabilities: ["Skills", "Python SDK", "Agents"],
      },
      {
        name: "google-developer-knowledge",
        slug: "Google Developer Knowledge",
        title: "Google Developer Knowledge",
        description:
          "Search and retrieve official documentation across Google Cloud, Gemini, Android, Firebase, Flutter, and Web. Requires Google Cloud credentials (ADC) or an API key.",
        icon: "BookOpen",
        tint: "text-[#34a853]",
        provider: "Google",
        capabilities: ["Skills", "MCP server", "Documentation"],
      },
      {
        name: "modern-web-guidance",
        slug: "Modern Web Guidance",
        title: "Modern Web Guidance",
        description: "Keep your coding agent up to date with the latest web best practices.",
        icon: "Globe",
        tint: "text-[#4285f4]",
        provider: "Google Chrome",
        capabilities: ["Skills", "Web", "Baseline"],
      },
      {
        name: "google-maps-platform",
        slug: "Google Maps Platform",
        title: "Google Maps Platform",
        description: "Integration skill and tools for Google Maps Platform APIs",
        icon: "MapPin",
        tint: "text-[#ea4335]",
        provider: "Google Maps Platform",
        capabilities: ["Skills", "Location"],
      },
      {
        name: "dart-flutter",
        slug: "Dart and Flutter",
        title: "Dart and Flutter",
        description:
          "Official plugin for Dart and Flutter that installs Flutter/Dart Skills, Rules, Custom Agents, and Dart MCP server for building natively compiled, visually stunning applications for mobile, web, desktop, and embedded devices from a single codebase",
        icon: "Layers",
        tint: "text-[#42a5f5]",
        provider: "Flutter Team",
        capabilities: ["Skills", "MCP server", "Agents", "Rules", "Cross-platform"],
      },
      {
        name: "data-agent-kit",
        slug: "Data Agent Kit",
        title: "Data Agent Kit",
        description:
          "This plugin provides a specialized suite of skills for data engineers and database practitioners working on Google Cloud. It acts as an expert assistant, allowing you to use natural language prompts in your preferred coding agent to architect complex data pipelines, transform data with dbt, write Spark and BigQuery SQL notebooks, and orchestrate end-to-end workflows across GCP's data ecosystem.",
        icon: "Database",
        tint: "text-[#4285f4]",
        provider: "Google LLC",
        capabilities: ["Skills", "MCP server", "Hooks", "Data Engineering", "Google Cloud"],
      },
      {
        name: "google-cloud-developer",
        slug: "Google Cloud Developer",
        title: "Google Cloud Developer",
        description:
          "Google Cloud guidance for coding agents: first-project onboarding, authentication and credential selection, and safety-critical validation for gcloud CLI commands. Includes the Google Developer Knowledge MCP server for grounded, up-to-date Google Cloud documentation.",
        icon: "Cloud",
        tint: "text-[#4285f4]",
        provider: "Google LLC",
        capabilities: ["Skills", "MCP server", "Rules", "Cloud"],
      },
      {
        name: "google-health-developer",
        slug: "Google Health Developer",
        title: "Google Health Developer",
        description:
          "Search and retrieve official Google Health API documentation on developers.google.com/health through the Google Health Developer MCP server.",
        icon: "Activity",
        tint: "text-[#34a853]",
        provider: "Google LLC",
        capabilities: ["MCP server", "Rules", "Health"],
      },
      {
        name: "google-home-developer",
        slug: "Google Home Developer",
        title: "Google Home Developer",
        description:
          "Search official Google Home, Matter, and OpenThread documentation and query Cloud-to-cloud user feedback integration diagnostics through the Google Home Developer MCP server.",
        icon: "Blocks",
        tint: "text-[#4285f4]",
        provider: "Google",
        capabilities: ["Skills", "MCP server", "Smart Home"],
      },
      {
        name: "elephant-goldfish-model",
        slug: "Elephant-Goldfish Model",
        title: "Elephant-Goldfish Model",
        description: "Develop ideas with context and review documents with fresh eyes.",
        icon: "BookOpen",
        tint: "text-[#4285f4]",
        provider: "Google",
        capabilities: ["Skills", "Agents", "Writing", "Review"],
      },
    ],
  },
  {
    id: "design-creative-media",
    title: "Design, Creative & Media",
    subtitle: "Design, creative, and media tools.",
    preview: 6,
    items: [
      {
        name: "canva",
        slug: "Canva",
        title: "Canva",
        description: "Create, edit, review, resize, and brand-check Canva designs with the Canva MCP server.",
        icon: "Palette",
        tint: "text-[#7d2ae8]",
        provider: "Canva",
        capabilities: ["Skills", "MCP server", "Design", "Brand"],
      },
      {
        name: "figma",
        slug: "Figma",
        title: "Figma",
        description: "Turn Figma designs into production code, map components with Code Connect, and create or edit Figma files.",
        overview:
          "Inspect Figma frames, design tokens, and Code Connect mappings so your agent builds components that match your design system.",
        prompts: [
          "Implement this Figma frame using our existing Tailwind design tokens",
          "Extract spacing and color variables from the selected Figma file",
          "Audit our React card component against the latest Figma spec",
        ],
        icon: "PenTool",
        tint: "text-[#f24e1e]",
        provider: "Figma",
        capabilities: ["Skills", "MCP server", "Design tokens"],
      },
      {
        name: "invideo",
        slug: "invideo",
        title: "invideo",
        description: "Connect your agent to invideo's AI-native video editor. It trims, grades and mixes on a real timeline while you watch every change land.",
        icon: "Video",
        tint: "text-[#ffd84d]",
        provider: "invideo",
        capabilities: ["Skills", "MCP server", "Video"],
      },
      {
        name: "kling-ai",
        slug: "Kling AI",
        title: "Kling AI",
        description: "Create and edit images with Kling Image 4.0, generate Kling 4.0 and Flash videos with supported HDR settings, reuse Elements, and track tasks.",
        icon: "Image",
        tint: "text-foreground",
        provider: "Kling AI",
        capabilities: ["Skills", "MCP server", "Images", "Video"],
      },
      {
        name: "mobbin",
        slug: "Mobbin",
        title: "Mobbin",
        description:
          "Give your AI agent 600,000+ real app screens, and the skills to use them. Includes the Mobbin MCP and a skill that redesigns your screen from patterns real apps ship, in your own design system, with the references behind every change.",
        icon: "LayoutGrid",
        tint: "text-foreground",
        provider: "Mobbin",
        capabilities: ["Skills", "MCP server", "UI patterns"],
      },
    ],
  },
  {
    id: "science",
    title: "Science",
    subtitle: "Agent skills, databases, and interactive viewers for scientific research.",
    preview: 6,
    items: [
      {
        name: "science-overview",
        slug: "Science Overview",
        title: "Science Overview",
        description: "Science highlights, and an overview of the main science plugins.",
        icon: "Atom",
        tint: "text-foreground",
        provider: "Official",
        capabilities: ["Skills", "Research"],
      },
      {
        name: "scientific-literature",
        slug: "Scientific Literature",
        title: "Scientific Literature",
        description: "Search, synthesize, and review scientific literature, clinical trials, and preprints.",
        icon: "BookOpen",
        tint: "text-[#eab308]",
        provider: "Official",
        capabilities: ["Skills", "MCP server", "UI Plugins", "Literature", "Preprints"],
      },
      {
        name: "structural-biology",
        slug: "Structural Biology",
        title: "Structural Biology",
        description: "Tools to analyze protein sequence, structure, function, interactions, and pathways.",
        icon: "Dna",
        tint: "text-[#a855f7]",
        provider: "Official",
        capabilities: ["Skills", "MCP server", "Rules", "UI Plugins", "Proteins"],
      },
      {
        name: "genomics",
        slug: "Genomics",
        title: "Genomics",
        description: "AlphaGenome and major genetics databases to analyze DNA variants, gene regulation, and links between genes and disease.",
        icon: "Microscope",
        tint: "text-[#4ade80]",
        provider: "Official",
        capabilities: ["Skills", "Databases", "Genomics"],
      },
      {
        name: "chemistry",
        slug: "Chemistry",
        title: "Chemistry",
        description: "Tools to work with molecules, their properties, and the data associated with them.",
        icon: "FlaskConical",
        tint: "text-[#60a5fa]",
        provider: "Official",
        capabilities: ["Skills", "Molecules", "Cheminformatics"],
      },
      {
        name: "mass-spectrometry",
        slug: "Mass Spectrometry",
        title: "Mass Spectrometry",
        description:
          "Collection of tools for tandem mass spectrometry (MS/MS) analysis, including spectrum preprocessing, GNPS and MoNA spectral library search, SIRIUS formula prediction, and MetFrag and MAGMa fragment annotation.",
        icon: "TestTubes",
        tint: "text-[#f87171]",
        provider: "Official",
        capabilities: ["Skills", "Spectrometry", "MS/MS"],
      },
    ],
  },
  /* Other Marketplace shelves remain commented out until their integrations are ready to enable.
  {
    id: "productivity",
    title: "Productivity & Project Management",
    subtitle: "Plan work, track issues, sign documents, and manage your notes and files.",
    preview: 6,
    items: [
      {
        name: "atlassian-teamwork",
        slug: "atlassian",
        title: "Atlassian Teamwork Graph CLI",
        description: "Teamwork Graph CLI is Atlassian's agent-first interface for Jira, Confluence, and Bitbucket.",
        icon: "Workflow",
        tint: "text-[#2684ff]",
        provider: "Atlassian",
        capabilities: ["Skills", "CLI", "Issues"],
      },
      {
        name: "clickup",
        slug: "clickup",
        title: "ClickUp",
        description: "Connect to your ClickUp workspace to manage tasks and track time.",
        icon: "CheckSquare",
        tint: "text-[#ff5c9d]",
        provider: "ClickUp",
        capabilities: ["MCP server", "Tasks"],
      },
      {
        name: "linear",
        slug: "linear",
        title: "Linear",
        description: "Issues, projects, cycles, and comments from Linear.",
        icon: "CircleDot",
        tint: "text-[#7d84f5]",
        provider: "Linear",
        capabilities: ["MCP server", "OAuth", "Issues"],
        mcp: MCP_BY_NAME.linear,
      },
      {
        name: "notion",
        slug: "notion",
        title: "Notion",
        description: "Search, read, and update pages and databases in Notion.",
        icon: "NotebookText",
        tint: "text-foreground",
        provider: "Notion",
        capabilities: ["MCP server", "OAuth", "Docs"],
        mcp: MCP_BY_NAME.notion,
      },
      {
        name: "slack",
        slug: "slack",
        title: "Slack",
        description: "Read channels, search threads, and post team updates.",
        icon: "Hash",
        tint: "text-[#e9a820]",
        provider: "Slack",
        capabilities: ["MCP server", "OAuth", "Messaging"],
        mcp: MCP_BY_NAME.slack,
      },
      {
        name: "docusign",
        slug: "docusign",
        title: "Docusign",
        description: "Prepare, send, and track documents for e-signature.",
        icon: "FileSignature",
        tint: "text-[#ffd84d]",
        provider: "Docusign",
        capabilities: ["MCP server", "E-signature"],
      },
      {
        name: "dropbox",
        slug: "dropbox",
        title: "Dropbox",
        description: "Search, read, and organize files in your Dropbox.",
        icon: "Package",
        tint: "text-[#0061ff]",
        provider: "Dropbox",
        capabilities: ["MCP server", "Files"],
      },
      {
        name: "zapier",
        slug: "zapier",
        title: "Zapier",
        description: "Automate workflows across 10,000+ apps and services.",
        icon: "Zap",
        tint: "text-[#ff4f00]",
        provider: "Zapier",
        capabilities: ["MCP server", "Automation"],
      },
    ],
  },
  {
    id: "cloud-hosting",
    title: "Cloud Hosting & Deployment",
    subtitle: "Deploy and host your apps, sites, and their backends.",
    preview: 6,
    items: [
      {
        name: "cloudflare",
        slug: "cloudflare",
        title: "Cloudflare",
        description: "Build, deploy and manage apps on Cloudflare Workers, storage, and AI.",
        icon: "Cloud",
        tint: "text-[#f6821f]",
        provider: "Cloudflare",
        capabilities: ["Skills", "MCP server", "Edge"],
      },
      {
        name: "netlify",
        slug: "netlify",
        title: "Netlify",
        description: "Build and deploy on Netlify: functions, edge functions, blobs, and databases.",
        icon: "Globe",
        tint: "text-[#32e6e2]",
        provider: "Netlify",
        capabilities: ["Skills", "MCP server", "Hosting"],
      },
      {
        name: "vercel",
        slug: "vercel",
        title: "Vercel",
        description: "Build and deploy web apps and AI agents on Vercel.",
        icon: "Triangle",
        tint: "text-foreground",
        provider: "Vercel",
        capabilities: ["MCP server", "OAuth", "Deployments"],
        mcp: MCP_BY_NAME.vercel,
      },
      {
        name: "railway",
        slug: "railway",
        title: "Railway",
        description: "Deploy, configure, monitor, and troubleshoot apps.",
        icon: "TrainFront",
        tint: "text-foreground",
        provider: "Railway",
        capabilities: ["Skills", "CLI", "Hosting"],
      },
      {
        name: "spacefast",
        slug: "spacefast",
        title: "Spacefast",
        description: "Turn an idea into a website, dashboard, report, and more.",
        icon: "Rocket",
        tint: "text-[#3ecf8e]",
        provider: "Spacefast",
        capabilities: ["MCP server", "Publishing"],
      },
      {
        name: "wix",
        slug: "wix",
        title: "Wix",
        description: "Build Wix apps and headless sites, and manage content.",
        icon: "LayoutTemplate",
        tint: "text-foreground",
        provider: "Wix",
        capabilities: ["MCP server", "CMS"],
      },
      {
        name: "render",
        slug: "render",
        title: "Render",
        description: "Deploy services, cron jobs, and databases on Render.",
        icon: "Server",
        tint: "text-[#46e3b7]",
        provider: "Render",
        capabilities: ["MCP server", "Hosting"],
      },
    ],
  },
  {
    id: "developer-tools",
    title: "Developer Tools",
    subtitle: "APIs, services, and tools to build, test, secure, and run your apps.",
    preview: 6,
    items: [
      {
        name: "github",
        slug: "github",
        title: "GitHub",
        description: "Repos, issues, pull requests, and code reviews on GitHub.",
        icon: "Github",
        tint: "text-foreground",
        provider: "GitHub",
        capabilities: ["MCP server", "Bearer token", "Git"],
        mcp: MCP_BY_NAME.github,
      },
      {
        name: "arize-ax",
        slug: "arize-ax",
        title: "Arize AX",
        description: "Query Arize AX projects, traces, datasets, and evaluations.",
        icon: "Activity",
        tint: "text-[#a78bfa]",
        provider: "Arize",
        capabilities: ["Skills", "Tracing", "Evals"],
      },
      {
        name: "auth0",
        slug: "auth0",
        title: "Auth0",
        description: "Add Auth0 authentication to any app: login, MFA, SSO, and RBAC.",
        icon: "ShieldCheck",
        tint: "text-foreground",
        provider: "Auth0",
        capabilities: ["Skills", "Auth", "Security"],
      },
      {
        name: "sentry",
        slug: "sentry",
        title: "Sentry",
        description: "Inspect errors, release health, and traces from Sentry.",
        icon: "Bug",
        tint: "text-[#a78bfa]",
        provider: "Sentry",
        capabilities: ["MCP server", "OAuth", "Observability"],
        mcp: MCP_BY_NAME.sentry,
      },
      {
        name: "supabase",
        slug: "supabase",
        title: "Supabase",
        description: "Tables, SQL queries, migrations, and edge functions in Supabase.",
        icon: "Database",
        tint: "text-[#3ecf8e]",
        provider: "Supabase",
        capabilities: ["MCP server", "OAuth", "Database"],
        mcp: MCP_BY_NAME.supabase,
      },
      {
        name: "playwright",
        slug: "playwright",
        title: "Playwright",
        description: "Drive a real browser for testing and inspection from the agent.",
        icon: "Drama",
        tint: "text-[#2ead33]",
        provider: "Playwright",
        capabilities: ["MCP server", "Browser", "Testing"],
        mcp: MCP_BY_NAME.playwright,
      },
      {
        name: "base44",
        slug: "base44",
        title: "Base44",
        description: "Build and deploy Base44 full-stack apps: CLI projects and SDK.",
        icon: "Blocks",
        tint: "text-[#ff5a1f]",
        provider: "Base44",
        capabilities: ["Skills", "CLI", "Full-stack"],
      },
      {
        name: "better-stack",
        slug: "better-stack",
        title: "Better Stack",
        description: "Investigate incidents, query logs and traces, and check on-call.",
        icon: "Bell",
        tint: "text-[#8b5cf6]",
        provider: "Better Stack",
        capabilities: ["MCP server", "Incidents", "Logs"],
      },
      {
        name: "browserbase",
        slug: "browserbase",
        title: "Browserbase",
        description: "Give your agent a cloud browser: navigate, click, type, and extract.",
        icon: "AppWindow",
        tint: "text-[#f6511d]",
        provider: "Browserbase",
        capabilities: ["MCP server", "Browser"],
      },
      {
        name: "clerk",
        slug: "clerk",
        title: "Clerk",
        description: "Add authentication and user management with Clerk.",
        icon: "Fingerprint",
        tint: "text-[#6c47ff]",
        provider: "Clerk",
        capabilities: ["Skills", "Auth"],
      },
      {
        name: "neon",
        slug: "neon",
        title: "Neon",
        description: "Serverless Postgres branches, schemas, and SQL queries.",
        icon: "DatabaseZap",
        tint: "text-[#34d59a]",
        provider: "Neon",
        capabilities: ["MCP server", "OAuth", "Postgres"],
        mcp: MCP_BY_NAME.neon,
      },
      {
        name: "posthog",
        slug: "posthog",
        title: "PostHog",
        description: "Product analytics, insights, and feature flags from PostHog.",
        icon: "ChartLine",
        tint: "text-[#f9bd2b]",
        provider: "PostHog",
        capabilities: ["MCP server", "OAuth", "Analytics"],
        mcp: MCP_BY_NAME.posthog,
      },
      {
        name: "datadog",
        slug: "datadog",
        title: "Datadog",
        description: "Monitors, logs, metrics, and incidents from Datadog.",
        icon: "Activity",
        tint: "text-[#a78bfa]",
        provider: "Datadog",
        capabilities: ["MCP server", "OAuth", "Observability"],
        mcp: MCP_BY_NAME.datadog,
      },
      {
        name: "firecrawl",
        slug: "firecrawl",
        title: "Firecrawl",
        description: "Fetch, crawl, and extract clean markdown from web pages.",
        icon: "Flame",
        tint: "text-[#ff6b35]",
        provider: "Firecrawl",
        capabilities: ["MCP server", "Web"],
        mcp: MCP_BY_NAME.firecrawl,
      },
    ],
  },
  {
    id: "business",
    title: "Business",
    subtitle: "Payments, CRM, accounting, data, identity, customer support, marketing, and workflow automation.",
    preview: 6,
    items: [
      {
        name: "bigin",
        slug: "bigin",
        title: "Bigin",
        description: "Manage your Bigin CRM: review deals, contacts, and pipelines.",
        icon: "Filter",
        tint: "text-[#1fae5a]",
        provider: "Zoho",
        capabilities: ["MCP server", "CRM"],
      },
      {
        name: "databricks",
        slug: "databricks",
        title: "Databricks",
        description: "Databricks skills for the CLI, Apps, Lakebase, and Lakeflow Jobs.",
        icon: "Database",
        tint: "text-[#ff3621]",
        provider: "Databricks",
        capabilities: ["Skills", "Data", "SQL"],
      },
      {
        name: "stripe",
        slug: "stripe",
        title: "Stripe",
        description: "Accept payments, manage customers, invoices, and logs with Stripe.",
        icon: "CreditCard",
        tint: "text-[#7a73ff]",
        provider: "Stripe",
        capabilities: ["MCP server", "OAuth", "Payments"],
        mcp: MCP_BY_NAME.stripe,
      },
      {
        name: "intercom",
        slug: "intercom",
        title: "Intercom",
        description: "Search Intercom conversations, contacts, and companies.",
        icon: "MessageCircle",
        tint: "text-foreground",
        provider: "Intercom",
        capabilities: ["MCP server", "Support"],
      },
      {
        name: "levels-fyi",
        slug: "levels-fyi",
        title: "Levels.fyi",
        description: "Salaries, jobs & career advice from Levels.fyi.",
        icon: "TrendingUp",
        tint: "text-[#4aa3ff]",
        provider: "Levels.fyi",
        capabilities: ["MCP server", "Career"],
      },
      {
        name: "semrush",
        slug: "semrush",
        title: "Semrush",
        description: "SEO workflows on live Semrush data: keyword research and audits.",
        icon: "Search",
        tint: "text-[#ff642d]",
        provider: "Semrush",
        capabilities: ["MCP server", "SEO"],
      },
      {
        name: "hubspot",
        slug: "hubspot",
        title: "HubSpot",
        description: "Contacts, deals, and tickets from your HubSpot CRM.",
        icon: "CircleUser",
        tint: "text-[#ff7a59]",
        provider: "HubSpot",
        capabilities: ["MCP server", "CRM"],
      },
      {
        name: "quickbooks",
        slug: "quickbooks",
        title: "QuickBooks",
        description: "Invoices, expenses, and reports from QuickBooks.",
        icon: "Scale",
        tint: "text-[#2ca01c]",
        provider: "Intuit",
        capabilities: ["MCP server", "Accounting"],
      },
    ],
  },
  {
    id: "more-plugins",
    title: "More Plugins",
    subtitle: "Explore other marketplace customizations.",
    preview: 6,
    items: [
      {
        name: "looker",
        slug: "looker",
        title: "Looker",
        description: "Connect to your managed Looker MCP server to query data and LookML.",
        icon: "LineChart",
        tint: "text-[#4285f4]",
        provider: "Google",
        capabilities: ["MCP server", "BI", "Analytics"],
      },
      {
        name: "harvey",
        slug: "harvey",
        title: "Harvey",
        description: "Connect Harvey's legal AI for generation, Vault Q&A, and review.",
        icon: "Scale",
        tint: "text-foreground",
        provider: "Harvey",
        capabilities: ["MCP server", "Legal"],
      },
      {
        name: "n8n",
        slug: "n8n",
        title: "n8n",
        description: "Build, test, and manage n8n workflows and agents.",
        icon: "Workflow",
        tint: "text-[#ea4b71]",
        provider: "n8n",
        capabilities: ["Skills", "MCP server", "Workflows"],
      },
      {
        name: "adspirer",
        slug: "adspirer",
        title: "Adspirer Marketing Analytics",
        description: "Read-only marketing analytics: report spend, clicks, and performance.",
        icon: "BarChart3",
        tint: "text-foreground",
        provider: "Adspirer",
        capabilities: ["MCP server", "Marketing"],
      },
      {
        name: "any-do",
        slug: "any-do",
        title: "Any.do",
        description: "Manage your Any.do personal tasks, workspace boards, and lists.",
        icon: "CheckSquare",
        tint: "text-[#2563eb]",
        provider: "Any.do",
        capabilities: ["MCP server", "Tasks"],
      },
      {
        name: "boardwise",
        slug: "boardwise",
        title: "BoardWise",
        description: "General guidance for licensed professionals facing board matters.",
        icon: "ClipboardList",
        tint: "text-foreground",
        provider: "BoardWise",
        capabilities: ["Skills", "Compliance"],
      },
    ],
  },
  */
];

/** Flat lookup of every active catalog plugin (including Featured when enabled). */
export const ALL_CATALOG_ITEMS: readonly CatalogItem[] = [
  ...(FEATURED ? [FEATURED] : []),
  ...CATALOG.flatMap((category) => category.items),
];

/** Plugin names belonging to the Build with Google shelf (synced locally via Rust). */
export const BUILD_WITH_GOOGLE_PLUGIN_NAMES: ReadonlySet<string> = new Set(
  CATALOG.find((category) => category.id === "build-with-google")?.items.map((item) => item.name) ?? [],
);

/** Plugin names belonging to the Design, Creative & Media shelf (synced locally via Rust). */
export const DESIGN_CREATIVE_MEDIA_PLUGIN_NAMES: ReadonlySet<string> = new Set(
  CATALOG.find((category) => category.id === "design-creative-media")?.items.map((item) => item.name) ?? [],
);

/** Plugin names belonging to the Science shelf (synced locally via Rust). */
export const SCIENCE_PLUGIN_NAMES: ReadonlySet<string> = new Set(
  CATALOG.find((category) => category.id === "science")?.items.map((item) => item.name) ?? [],
);

/**
 * Primary slash-command token (without leading `/`) used when launching a starter
 * prompt from a plugin's detail page into chat (e.g. `gdocs`, `gemini-api`, `figma`).
 */
export function getPrimaryPluginCommand(item: CatalogItem): string {
  const detail = resolvePluginDetail(item);
  if (detail.commands.length === 1) {
    return detail.commands[0].command.replace(/^\//, "");
  }
  const exactMatch = detail.commands.find(
    (entry) => entry.command.replace(/^\//, "").toLowerCase() === item.name.toLowerCase(),
  );
  if (exactMatch) {
    return exactMatch.command.replace(/^\//, "");
  }
  return item.name;
}

const PLUGIN_BY_COMMAND_NAME: ReadonlyMap<string, CatalogItem> = (() => {
  const map = new Map<string, CatalogItem>();
  const register = (key: string, item: CatalogItem) => {
    const clean = key.trim().replace(/^\//, "").toLowerCase();
    if (!clean || /\s/.test(clean) || map.has(clean)) return;
    map.set(clean, item);
  };
  for (const item of ALL_CATALOG_ITEMS) {
    register(item.name, item);
    if (item.slug && !/\s/.test(item.slug)) register(item.slug, item);
    const detail = resolvePluginDetail(item);
    for (const cmd of detail.commands) {
      register(cmd.command, item);
    }
  }
  return map;
})();

/** All known catalog plugin slash command names (lowercased, without leading `/`). */
export const ALL_PLUGIN_COMMAND_NAMES: ReadonlySet<string> = new Set(PLUGIN_BY_COMMAND_NAME.keys());

/** Look up the marketplace plugin associated with a slash command name (with or without leading `/`). */
export function findCatalogPluginForCommand(commandName: string): CatalogItem | null {
  const clean = commandName.trim().replace(/^\//, "").toLowerCase();
  if (!clean) return null;
  return PLUGIN_BY_COMMAND_NAME.get(clean) ?? null;
}
