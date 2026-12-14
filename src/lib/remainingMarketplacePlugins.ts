import { RECOMMENDED, type RecommendedServer } from "@/lib/mcpServers";
import type {
  CatalogCategory,
  CatalogItem,
  PluginAgentSpec,
  PluginCommand,
  PluginMcpServerSpec,
  PluginOverviewDoc,
  PluginRuleSpec,
  PluginUiPluginSpec,
} from "@/lib/pluginCatalog";
import type { PluginEnrichment } from "@/lib/pluginEnrichment";

const MCP_BY_NAME: Record<string, RecommendedServer> = Object.fromEntries(
  RECOMMENDED.map((server) => [server.name, server]),
);

interface PluginSpecInput {
  name: string;
  slug?: string;
  title: string;
  description: string;
  provider: string;
  icon: string;
  tint: string;
  capabilities: readonly string[];
  mcpPreset?: string;
  version: string;
  developerUrl?: string;
  websiteUrl: string;
  repositoryUrl?: string;
  prompts: readonly string[];
  commands: readonly PluginCommand[];
  mcpServers?: readonly PluginMcpServerSpec[];
  agents?: readonly PluginAgentSpec[];
  rules?: readonly PluginRuleSpec[];
  uiPlugins?: readonly PluginUiPluginSpec[];
  prerequisites?: string;
  overviewDoc?: PluginOverviewDoc;
}

function mcpSpec(
  name: string,
  url: string,
  tools: readonly [string, string, number][],
  opts?: { authBadge?: "OAUTH" | "BEARER" | "NONE"; noSignInNeeded?: boolean },
): PluginMcpServerSpec {
  let domain = url;
  try {
    domain = new URL(url).hostname;
  } catch {
    domain = url;
  }
  const mappedTools = tools.map(([toolName, description, tokens]) => ({
    name: toolName,
    description,
    tokens,
  }));
  const tokens = mappedTools.reduce((sum, t) => sum + (t.tokens ?? 140), 0);
  return {
    name,
    url,
    domain,
    authBadge: opts?.authBadge ?? "OAUTH",
    noSignInNeeded: opts?.noSignInNeeded,
    tokens,
    tools: mappedTools,
  };
}

function toRecommendedMcp(spec: PluginSpecInput): RecommendedServer | undefined {
  if (spec.mcpPreset && MCP_BY_NAME[spec.mcpPreset]) {
    return MCP_BY_NAME[spec.mcpPreset];
  }
  const primary = spec.mcpServers?.[0];
  if (!primary || !/^https?:\/\//i.test(primary.url)) {
    return undefined;
  }
  return {
    name: primary.name,
    title: spec.title,
    description: spec.description,
    target: primary.url,
    auth:
      primary.noSignInNeeded || primary.authBadge === "NONE"
        ? "none"
        : primary.authBadge === "BEARER"
          ? "bearer"
          : "oauth",
    icon: spec.icon,
    tint: spec.tint,
  };
}

function toCatalogItem(spec: PluginSpecInput): CatalogItem {
  const mcp = toRecommendedMcp(spec);
  return {
    name: spec.name,
    slug: spec.slug ?? spec.name,
    title: spec.title,
    description: spec.description,
    icon: spec.icon,
    tint: spec.tint,
    provider: spec.provider,
    capabilities: spec.capabilities,
    ...(mcp ? { mcp } : {}),
  };
}

/**
 * MCP-only (and MCP + Agent) plugins whose upstream Antigravity bundles do not ship
 * slash-command skills, so their detail pages show `Overview | MCP` (no fake `Skills` tab).
 */
const MCP_ONLY_PLUGIN_NAMES = new Set([
  "any-do",
  "clickup",
  "dropbox",
  "granola",
  "linear",
  "monday-com",
  "pandadoc",
  "better-stack",
  "context7",
  "crowdstrike-falcon",
  "datadog",
  "grafana-cloud",
  "keenable",
  "keenable-select",
  "parallel",
  "sentinelone-purple-ai",
  "bigin",
  "intercom",
  "levels-fyi",
  "semrush",
  "stripe",
  "wispr-flow",
  "zapier",
  "zoho-books",
  "zoho-desk",
  "zoho-projects",
  "looker",
  "harvey",
  "adspirer-marketing-analytics",
  "aiven",
  "bird",
  "cobrief",
  "descrybe-legal-engine",
  "directcase-legal-search",
  "firecrawl",
  "ideals",
  "legal-data-hunter",
  "legalquants",
  "midpage-legal-research",
  "orca-security",
]);

function toEnrichment(spec: PluginSpecInput): PluginEnrichment {
  const isMcpOnly = MCP_ONLY_PLUGIN_NAMES.has(spec.name);
  const commands = isMcpOnly ? [] : spec.commands;
  const toolPills =
    spec.mcpServers && spec.mcpServers.length > 0
      ? spec.mcpServers
          .flatMap((server) => server.tools.map((tool) => `\`${tool.name}\``))
          .slice(0, 6)
          .join(", ")
      : "";
  const defaultOverviewDoc: PluginOverviewDoc = {
    heading: spec.title,
    lead: toolPills
      ? `${spec.description} Provides ${toolPills} via ${spec.title} MCP.`
      : spec.description,
    ...(spec.prerequisites ? { prerequisites: spec.prerequisites } : {}),
  };

  return {
    version: spec.version,
    developer: spec.provider,
    developerUrl: spec.developerUrl ?? spec.websiteUrl,
    websiteUrl: spec.websiteUrl,
    ...(spec.repositoryUrl ? { repositoryUrl: spec.repositoryUrl } : {}),
    prompts: spec.prompts,
    commands,
    ...(spec.mcpServers ? { mcpServers: spec.mcpServers } : {}),
    ...(spec.agents ? { agents: spec.agents } : {}),
    ...(spec.rules ? { rules: spec.rules } : {}),
    ...(spec.uiPlugins ? { uiPlugins: spec.uiPlugins } : {}),
    overviewDoc: spec.overviewDoc ?? defaultOverviewDoc,
  };
}

// ─── Shelf 5: Productivity & Project Management (11 plugins: 6 preview + 5 more) ───

const PRODUCTIVITY_SPECS: readonly PluginSpecInput[] = [
  {
    name: "any-do",
    slug: "anydo",
    title: "Any.do",
    description:
      "Manage Any.do personal tasks, workspace boards and sections, subtasks, reminders, and connected calendar events from your agent.",
    provider: "Any.do",
    icon: "CheckSquare",
    tint: "text-[#0088ff]",
    capabilities: ["Skills", "MCP server", "Tasks", "Calendar"],
    version: "1.0.4",
    websiteUrl: "https://www.any.do",
    prompts: [
      "List my overdue Any.do tasks and group them by workspace board",
      "Create a sprint checklist in Any.do with subtasks and due dates for Friday",
      "Check today's connected calendar events and suggest time blocks for my top tasks",
    ],
    commands: [
      {
        command: "/anydo",
        description:
          "Manage Any.do personal tasks, workspace boards, sections, subtasks, reminders, and connected calendar events.",
        tokens: 186,
      },
    ],
    mcpServers: [
      mcpSpec("anydo", "https://mcp.any.do/mcp", [
        ["list_tasks", "List personal and workspace tasks with due dates, priority, and section filters.", 165],
        ["create_task", "Create a new Any.do task or subtask with reminder and board assignment.", 180],
        ["list_boards", "List Any.do workspace boards and sections.", 140],
        ["list_calendar_events", "Read connected calendar events alongside scheduled tasks.", 155],
      ]),
    ],
    prerequisites: "1. Add the **Any.do** plugin and complete OAuth sign-in in the **Accounts** tab.",
  },
  {
    name: "atlassian-teamwork",
    slug: "atlassian-twg-cli",
    title: "Atlassian Teamwork Graph CLI",
    description:
      "Teamwork Graph CLI is Atlassian's agent-first interface to your entire work context: Jira issues, Confluence pages, Bitbucket PRs, along with your connected third-party data sources.",
    provider: "Atlassian",
    icon: "Workflow",
    tint: "text-[#2684ff]",
    capabilities: ["Skills", "CLI", "Jira", "Confluence", "Bitbucket"],
    version: "1.3.0",
    websiteUrl: "https://www.atlassian.com",
    prompts: [
      "Search Jira and Confluence for everything related to our Q4 auth migration",
      "Summarize open Bitbucket pull requests linked to my assigned Jira sprint issues",
      "Draft a Confluence RFC from the latest architecture decisions in this repo",
    ],
    commands: [
      {
        command: "/atlassian-twg-cli",
        description:
          "Query and update Jira issues, Confluence pages, Bitbucket PRs, and Atlassian Teamwork Graph context via the TWG CLI.",
        tokens: 214,
      },
      {
        command: "/jira-triage",
        description: "Triage incoming Jira issues, link duplicate bugs, and draft structured acceptance criteria.",
        tokens: 172,
      },
      {
        command: "/confluence-brief",
        description: "Synthesize linked Confluence specs and Jira epics into an actionable engineering brief.",
        tokens: 168,
      },
    ],
    prerequisites:
      "1. Install the Atlassian Teamwork Graph CLI (`twg`) and authenticate with `twg auth login`.\n2. Confirm your Atlassian site URL and project permissions.",
  },
  {
    name: "clickup",
    slug: "clickup",
    title: "ClickUp",
    description:
      "Connect to your ClickUp workspace — manage tasks, track time, and collaborate with your team without switching context.",
    provider: "ClickUp",
    icon: "CheckSquare",
    tint: "text-[#7b68ee]",
    capabilities: ["Skills", "MCP server", "Tasks", "Time tracking"],
    version: "1.1.2",
    websiteUrl: "https://clickup.com",
    prompts: [
      "Show all high-priority ClickUp tasks assigned to me in the current sprint",
      "Create a ClickUp task with subtasks from our release checklist",
      "Log 2 hours of engineering time on the active checkout refactor task",
    ],
    commands: [
      {
        command: "/clickup",
        description: "Create, search, update ClickUp tasks, docs, sprints, comments, and time entries via ClickUp MCP.",
        tokens: 194,
      },
    ],
    mcpServers: [
      mcpSpec("clickup", "https://mcp.clickup.com/mcp", [
        ["search_tasks", "Search tasks across ClickUp spaces, folders, and lists.", 170],
        ["create_task", "Create a ClickUp task with assignees, priority, tags, and due date.", 185],
        ["update_task", "Update task status, description, custom fields, or comments.", 165],
        ["log_time_entry", "Record billable or engineering time against a ClickUp task.", 150],
      ]),
    ],
    prerequisites: "1. Connect your ClickUp workspace via OAuth in the **Accounts** tab.",
  },
  {
    name: "docusign",
    slug: "docusign",
    title: "Docusign",
    description:
      "Build, test, and debug Docusign integrations with developer skills for authentication, template-based signing, envelope status, and troubleshooting.",
    provider: "Docusign",
    icon: "FileSignature",
    tint: "text-[#4c00ff]",
    capabilities: ["Skills", "E-signature", "API"],
    version: "1.1.0",
    websiteUrl: "https://developers.docusign.com",
    repositoryUrl: "https://github.com/docusign",
    prompts: [
      "Set up JWT Grant authentication for the Docusign eSignature REST API in TypeScript",
      "Build a template-based embedded signing flow and verify envelope status webhooks",
      "Debug a 401 consent_required error in our Docusign sandbox integration",
    ],
    commands: [
      {
        command: "/docusign",
        description: "Build, test, and debug Docusign eSignature authentication, templates, envelopes, and Connect webhooks.",
        tokens: 208,
      },
      {
        command: "/docusign-auth",
        description: "Configure OAuth Authorization Code Grant or JWT Grant authentication for Docusign APIs.",
        tokens: 176,
      },
      {
        command: "/docusign-envelopes",
        description: "Create template-based envelopes, embedded signing URLs, and status polling or webhook handlers.",
        tokens: 184,
      },
    ],
    prerequisites: "1. Create a free Docusign Developer account (`demo.docusign.net`) and Integration Key.",
  },
  {
    name: "dropbox",
    slug: "dropbox",
    title: "Dropbox",
    description:
      "Connect to Dropbox to search, inspect, summarize, share, collect uploads, organize folders, and clean up files with confirmation for write actions.",
    provider: "Dropbox",
    icon: "Package",
    tint: "text-[#0061ff]",
    capabilities: ["Skills", "MCP server", "Files", "Storage"],
    version: "1.0.6",
    websiteUrl: "https://www.dropbox.com",
    prompts: [
      "Search my Dropbox for Q4 investor decks and summarize the key financial metrics",
      "List duplicate or oversized files in /Projects/Archive before proposing a cleanup",
      "Create a file request folder in Dropbox for client design assets",
    ],
    commands: [
      {
        command: "/dropbox",
        description: "Search, inspect, summarize, organize, and share Dropbox files with explicit confirmation on writes.",
        tokens: 192,
      },
    ],
    mcpServers: [
      mcpSpec("dropbox", "https://mcp.dropbox.com/mcp", [
        ["search_files", "Search Dropbox files and folders by query, extension, or path.", 165],
        ["read_file_metadata", "Inspect file size, revisions, sharing state, and content preview.", 155],
        ["organize_folder", "Move or organize Dropbox files after user confirmation.", 170],
        ["create_file_request", "Create a Dropbox file request link to collect uploads.", 150],
      ]),
    ],
    prerequisites: "1. Authenticate your Dropbox account via OAuth in the **Accounts** tab.",
  },
  {
    name: "granola",
    slug: "granola",
    title: "Granola",
    description:
      "The AI notepad for meetings. Connect to your meeting history and use your conversation context to get things done.",
    provider: "Granola",
    icon: "NotebookText",
    tint: "text-[#a3e635]",
    capabilities: ["Skills", "MCP server", "Meetings", "Notes"],
    version: "1.0.3",
    websiteUrl: "https://www.granola.ai",
    prompts: [
      "Pull action items from my last three product sync meetings in Granola",
      "Summarize decisions from yesterday's architecture review and draft follow-up tickets",
      "Find every meeting where we discussed pricing tiers this month",
    ],
    commands: [
      {
        command: "/granola",
        description: "Search Granola meeting notes, transcripts, and action items to drive follow-up workflows.",
        tokens: 178,
      },
    ],
    mcpServers: [
      mcpSpec("granola", "https://mcp.granola.ai/mcp", [
        ["list_meetings", "List recent Granola meetings by date range, title, or participants.", 155],
        ["get_meeting_notes", "Fetch structured Granola notes and key takeaways for a meeting.", 170],
        ["search_transcripts", "Search across Granola meeting transcripts for topics or decisions.", 165],
      ]),
    ],
    prerequisites: "1. Connect your Granola account in the **Accounts** tab.",
  },
  {
    name: "linear",
    slug: "linear",
    title: "Linear",
    description:
      "The product development system for teams and agents. Manage issues, projects, and documents across your Linear workspace.",
    provider: "Linear",
    icon: "CircleDot",
    tint: "text-[#5e6ad2]",
    capabilities: ["Skills", "MCP server", "OAuth", "Issues", "Projects"],
    mcpPreset: "linear",
    version: "1.4.0",
    websiteUrl: "https://linear.app",
    prompts: [
      "List my active In Progress Linear issues for the current cycle",
      "Create a bug issue in Linear with reproduction steps and link it to this branch",
      "Summarize progress and blockers across our Q4 Launch Linear project",
    ],
    commands: [
      {
        command: "/linear",
        description: "Search, create, triage, and update Linear issues, projects, cycles, and workspace documents.",
        tokens: 204,
      },
      {
        command: "/linear-cycle-review",
        description: "Audit current cycle velocity, carryover issues, and unestimated blockers in Linear.",
        tokens: 168,
      },
    ],
    mcpServers: [
      mcpSpec("linear", "https://mcp.linear.app/mcp", [
        ["list_issues", "Filter Linear issues by team, assignee, cycle, state, or label.", 175],
        ["create_issue", "Create a Linear issue with title, description, priority, and project.", 185],
        ["update_issue", "Transition issue state, add comments, or update estimates.", 170],
        ["list_projects", "Inspect Linear projects, milestones, and status updates.", 160],
      ]),
    ],
    prerequisites: "1. Authenticate your Linear workspace via OAuth when adding the plugin.",
  },
  {
    name: "monday-com",
    slug: "monday",
    title: "monday.com",
    description:
      "Plan and track work in monday.com: create, update and assign items, write docs, and build forms that turn requests into items.",
    provider: "monday.com",
    icon: "LayoutGrid",
    tint: "text-[#ff3d57]",
    capabilities: ["Skills", "MCP server", "Boards", "Docs"],
    version: "1.1.0",
    websiteUrl: "https://monday.com",
    prompts: [
      "List stuck items across my Product Roadmap board in monday.com",
      "Create a new sprint group and populate tasks from our spec into monday.com",
      "Draft a monday workdoc summarizing this week's completed deliverables",
    ],
    commands: [
      {
        command: "/monday",
        description: "Query boards, create and assign items, write monday docs, and configure intake forms.",
        tokens: 196,
      },
    ],
    mcpServers: [
      mcpSpec("monday", "https://mcp.monday.com/mcp", [
        ["list_boards", "List monday.com boards, groups, and column schemas.", 160],
        ["create_item", "Create an item on a board with column values and owner.", 180],
        ["update_item_columns", "Update item status, timeline, or custom columns.", 165],
        ["create_workdoc", "Create or append content to a monday.com workdoc.", 155],
      ]),
    ],
    prerequisites: "1. Connect your monday.com account via OAuth in the **Accounts** tab.",
  },
  {
    name: "notion",
    slug: "notion",
    title: "Notion",
    description:
      "Connect to your Notion workspace with the Notion MCP server, plus skills for research, documentation, meeting prep, specs, trackers, and project updates.",
    provider: "Notion",
    icon: "NotebookText",
    tint: "text-foreground",
    capabilities: ["Skills", "MCP server", "OAuth", "Docs", "Databases"],
    mcpPreset: "notion",
    version: "1.5.0",
    websiteUrl: "https://www.notion.so",
    prompts: [
      "Search my Notion workspace for our API design spec and summarize open questions",
      "Create a structured RFC page in Notion from the current repository's architecture",
      "Prepare a meeting brief in Notion pulling recent updates from our sprint database",
    ],
    commands: [
      {
        command: "/notion",
        description: "Search, read, create, and update Notion pages, blocks, and databases via the Notion MCP server.",
        tokens: 212,
      },
      {
        command: "/notion-spec",
        description: "Draft technical specs, PRDs, and architecture decision records directly into a Notion page.",
        tokens: 178,
      },
      {
        command: "/notion-meeting-prep",
        description: "Gather linked Notion docs and database items to prepare a structured meeting brief.",
        tokens: 164,
      },
    ],
    mcpServers: [
      mcpSpec("notion", "https://mcp.notion.com/mcp", [
        ["notion_search", "Search Notion pages and databases by title or content.", 175],
        ["notion_fetch", "Retrieve full page blocks, comments, and database properties.", 185],
        ["notion_create_pages", "Create formatted Notion pages with Markdown content.", 195],
        ["notion_update_page", "Append or update blocks and database properties.", 180],
      ]),
    ],
    prerequisites: "1. Sign in to your Notion workspace via OAuth and select the pages to share.",
  },
  {
    name: "pandadoc",
    slug: "pandadoc",
    title: "PandaDoc",
    description:
      "Create and send proposals, quotes, and contracts for e-signature. Track signing progress and identify documents that need follow-up.",
    provider: "PandaDoc",
    icon: "FileSignature",
    tint: "text-[#248567]",
    capabilities: ["Skills", "MCP server", "Proposals", "E-signature"],
    version: "1.0.5",
    websiteUrl: "https://www.pandadoc.com",
    prompts: [
      "List PandaDoc proposals sent in the last 14 days that are still awaiting signature",
      "Draft a new enterprise quote from our SaaS Proposal template in PandaDoc",
      "Show signing status and viewer activity for the Acme Corp MSA",
    ],
    commands: [
      {
        command: "/pandadoc",
        description: "Create proposals, quotes, and contracts from PandaDoc templates and track e-signature status.",
        tokens: 184,
      },
    ],
    mcpServers: [
      mcpSpec("pandadoc", "https://mcp.pandadoc.com/mcp", [
        ["list_documents", "List PandaDoc documents filtered by status, recipient, or date.", 160],
        ["create_document_from_template", "Instantiate a PandaDoc document with pricing tables and tokens.", 185],
        ["get_document_status", "Inspect signing progress, views, and recipient audit events.", 155],
      ]),
    ],
    prerequisites: "1. Connect your PandaDoc workspace via OAuth in the **Accounts** tab.",
  },
  {
    name: "trello",
    slug: "trello",
    title: "Trello",
    description:
      "Official Trello plugin with the Trello MCP server and a skill for boards, lists, cards, checklists, Inbox, and Planner.",
    provider: "Atlassian Trello",
    icon: "LayoutGrid",
    tint: "text-[#0052cc]",
    capabilities: ["Skills", "MCP server", "Boards", "Cards"],
    version: "1.1.0",
    websiteUrl: "https://trello.com",
    prompts: [
      "Review my Trello Inbox cards and move them to the right project lists",
      "Create a Trello card with a QA checklist for our upcoming release",
      "Summarize cards due this week across my active Trello boards",
    ],
    commands: [
      {
        command: "/trello",
        description: "Manage Trello boards, lists, cards, checklists, labels, Inbox, and Planner schedules.",
        tokens: 188,
      },
    ],
    mcpServers: [
      mcpSpec("trello", "https://mcp.trello.com/mcp", [
        ["list_boards", "List accessible Trello boards and their lists.", 150],
        ["create_card", "Create a Trello card with description, labels, due date, and checklist.", 175],
        ["move_card", "Move a card between lists or update its checklist items.", 160],
      ]),
    ],
    prerequisites: "1. Sign in to Trello via OAuth in the **Accounts** tab.",
  },
];

// ─── Shelf 6: Cloud Hosting & Deployment (7 plugins: 6 preview + 1 more) ───

const CLOUD_HOSTING_SPECS: readonly PluginSpecInput[] = [
  {
    name: "cloudflare",
    slug: "cloudflare",
    title: "Cloudflare",
    description:
      "Build, deploy and manage apps on Cloudflare Workers, storage and AI, with platform skills and the Cloudflare API through one MCP server.",
    provider: "Cloudflare",
    icon: "Cloud",
    tint: "text-[#f38020]",
    capabilities: ["Skills", "MCP server", "Workers", "R2", "D1", "Workers AI"],
    version: "1.6.0",
    websiteUrl: "https://developers.cloudflare.com",
    repositoryUrl: "https://github.com/cloudflare/mcp-server-cloudflare",
    prompts: [
      "Scaffold a Cloudflare Worker with D1 database bindings and deploy a preview",
      "Inspect recent Cloudflare Worker error logs and CPU time metrics",
      "Configure an R2 bucket and Workers AI binding in wrangler.jsonc",
    ],
    commands: [
      {
        command: "/cloudflare",
        description: "Build, configure, and deploy Cloudflare Workers, Pages, D1, R2, KV, Queues, and Workers AI.",
        tokens: 224,
      },
      {
        command: "/cloudflare-workers",
        description: "Write and optimize Cloudflare Workers handlers, Durable Objects, and Wrangler config.",
        tokens: 186,
      },
      {
        command: "/cloudflare-observability",
        description: "Query live Worker logs, invocations, error rates, and traces via Cloudflare MCP.",
        tokens: 172,
      },
    ],
    mcpServers: [
      mcpSpec("cloudflare", "https://bindings.mcp.cloudflare.com/mcp", [
        ["workers_list", "List deployed Cloudflare Workers, routes, and bindings.", 170],
        ["d1_query", "Run read/write SQL queries against Cloudflare D1 databases.", 185],
        ["r2_buckets_list", "Inspect R2 storage buckets and object prefixes.", 155],
        ["observability_query", "Query Workers Analytics and live invocation logs.", 180],
      ]),
    ],
    prerequisites: "1. Authenticate your Cloudflare account via OAuth in the **Accounts** tab.\n2. Install `wrangler` (`npm i -D wrangler`) for local dev and deployments.",
  },
  {
    name: "netlify",
    slug: "netlify",
    title: "Netlify",
    description:
      "Build and deploy on Netlify: functions, edge functions, blobs, database, identity, forms, image CDN, caching, and AI Gateway, plus the Netlify MCP server.",
    provider: "Netlify",
    icon: "Globe",
    tint: "text-[#00c7b7]",
    capabilities: ["Skills", "MCP server", "Functions", "Edge", "Hosting"],
    version: "1.4.2",
    websiteUrl: "https://docs.netlify.com",
    repositoryUrl: "https://github.com/netlify/netlify-mcp",
    prompts: [
      "Create a Netlify Edge Function for geo-based routing and test it locally",
      "Inspect our latest failed Netlify deploy log and fix the build error",
      "Set up Netlify Blobs and Image CDN optimization for this site",
    ],
    commands: [
      {
        command: "/netlify",
        description: "Build, configure, and deploy Netlify sites, Functions, Edge Functions, Blobs, Forms, and AI Gateway.",
        tokens: 218,
      },
      {
        command: "/netlify-deploy",
        description: "Trigger preview or production deploys, inspect build logs, and manage environment variables.",
        tokens: 176,
      },
    ],
    mcpServers: [
      mcpSpec("netlify", "https://netlify-mcp.netlify.app/mcp", [
        ["list_sites", "List Netlify sites, production URLs, and deploy statuses.", 165],
        ["get_deploy_logs", "Fetch build and function logs for a specific deploy.", 180],
        ["manage_env_vars", "Inspect or set scoped Netlify site environment variables.", 170],
        ["trigger_deploy", "Create a new Netlify draft or production deployment.", 165],
      ]),
    ],
    prerequisites: "1. Connect your Netlify account via OAuth in the **Accounts** tab.",
  },
  {
    name: "railway",
    slug: "railway",
    title: "Railway",
    description:
      "Deploy, configure, monitor, and troubleshoot apps, databases, and infrastructure on Railway with Railway's agent skill and hosted MCP server.",
    provider: "Railway",
    icon: "TrainFront",
    tint: "text-foreground",
    capabilities: ["Skills", "MCP server", "Databases", "Hosting"],
    version: "1.2.1",
    websiteUrl: "https://docs.railway.com",
    prompts: [
      "Provision a PostgreSQL service on Railway and wire DATABASE_URL to my backend",
      "Inspect runtime crash logs for the staging deployment on Railway",
      "Configure a railway.toml healthcheck and zero-downtime deploy strategy",
    ],
    commands: [
      {
        command: "/railway",
        description: "Deploy, configure, monitor, and troubleshoot Railway services, databases, and environments.",
        tokens: 204,
      },
    ],
    mcpServers: [
      mcpSpec("railway", "https://mcp.railway.com/mcp", [
        ["list_projects", "List Railway projects, environments, and attached services.", 160],
        ["get_service_logs", "Fetch build and runtime logs for a Railway service.", 175],
        ["deploy_service", "Trigger a deployment or rollback for a Railway service.", 170],
        ["manage_variables", "Read or update Railway environment variables.", 155],
      ]),
    ],
    prerequisites: "1. Sign in to Railway via OAuth in the **Accounts** tab (or install `@railway/cli`).",
  },
  {
    name: "spacefast",
    slug: "spacefast",
    title: "Spacefast",
    description:
      "Turn an idea into a website, dashboard, report, or small web tool you can share. Build it in chat or bring your own work, and publish it with Spacefast.",
    provider: "Spacefast",
    icon: "Rocket",
    tint: "text-[#22c55e]",
    capabilities: ["Skills", "MCP server", "Publishing", "Design Systems", "Domains"],
    version: "1.2.0",
    websiteUrl: "https://spacefast.app",
    prompts: [
      "Build and publish a clean landing page for our new launch on Spacefast",
      "Apply our team's saved design system to this project and verify the build",
      "Connect a custom domain and check HTTPS status on my Spacefast Space",
    ],
    commands: [
      {
        command: "/spacefast",
        description:
          "Publish an existing website, app, report, or other artifact to Spacefast and verify its live link. Also read or manage team Memories and Skills.",
        tokens: 196,
      },
      {
        command: "/build-website",
        description:
          "Create and publish a new Spacefast website from a brief, such as a landing page, portfolio, report, or dashboard.",
        tokens: 204,
      },
      {
        command: "/edit-space",
        description:
          "Change the content, design, or source files of an existing Spacefast Space and apply visual review notes.",
        tokens: 188,
      },
      {
        command: "/share-space",
        description:
          "Change who can access a Spacefast Space or path: make it public, keep it private, invite people, or manage share links.",
        tokens: 162,
      },
      {
        command: "/custom-domain",
        description:
          "Find, check, and register domains through Spacefast forms, connect an owned domain to a Space, and check DNS and HTTPS.",
        tokens: 174,
      },
      {
        command: "/fix-deployment",
        description:
          "Diagnose a failed Spacefast build, publish, or live page, apply a fix supported by logs, or restore a known-good version.",
        tokens: 178,
      },
      {
        command: "/apply-design-system",
        description:
          "Apply a Spacefast team's saved design system to a new build or an explicitly requested source edit, then verify the result.",
        tokens: 184,
      },
      {
        command: "/import-design-system",
        description:
          "Save branding, design tokens, component standards, writing guidelines, and asset references into a Spacefast team's design system.",
        tokens: 168,
      },
      {
        command: "/update-design",
        description:
          "Bring a named existing Spacefast Space or linked project into alignment with the team's current saved design system.",
        tokens: 176,
      },
      {
        command: "/verify-design-system",
        description:
          "Check a Spacefast source build or preview against its saved team design system, including visual and editorial results.",
        tokens: 172,
      },
      {
        command: "/setup",
        description: "Check the Spacefast connection and continue the user's task.",
        tokens: 158,
      },
      {
        command: "/show-and-tell",
        description: "Submit a public Space to Show & Tell, read feedback, withdraw an entry, or browse approved work.",
        tokens: 148,
      },
      {
        command: "/moderate-show-and-tell",
        description: "Review Show & Tell submissions as an authorized moderator: edit, approve, decline, or unlist entries.",
        tokens: 146,
      },
    ],
    mcpServers: [
      mcpSpec("spacefast", "https://mcp.spacefast.app/mcp", [
        ["publish", "Publish a built directory or web artifact to a live Spacefast URL.", 210],
      ]),
    ],
    prerequisites: "1. Connect your Spacefast account in the **Accounts** tab to publish Spaces and sync team design systems.",
  },
  {
    name: "vercel",
    slug: "vercel",
    title: "Vercel",
    description:
      "Build and deploy web apps and AI agents on Vercel with skills for Next.js, AI SDK, and cloud services, plus the official Vercel MCP server.",
    provider: "Vercel",
    icon: "Triangle",
    tint: "text-foreground",
    capabilities: ["Skills", "MCP server", "OAuth", "Next.js", "AI SDK", "Deployments"],
    mcpPreset: "vercel",
    version: "1.5.0",
    websiteUrl: "https://vercel.com/docs",
    prompts: [
      "Inspect my latest Vercel preview deployment logs and diagnose the build failure",
      "Build a streaming chat endpoint using the Vercel AI SDK and Next.js App Router",
      "Check environment variables and domain aliases on my production Vercel project",
    ],
    commands: [
      {
        command: "/vercel",
        description: "Deploy projects, inspect preview builds and runtime logs, and manage domains and env vars on Vercel.",
        tokens: 214,
      },
      {
        command: "/nextjs-app-router",
        description: "Apply Next.js App Router, Server Actions, caching, and Edge Runtime best practices.",
        tokens: 192,
      },
      {
        command: "/vercel-ai-sdk",
        description: "Build streaming AI agents, tool calling, and structured outputs with the Vercel AI SDK.",
        tokens: 198,
      },
    ],
    mcpServers: [
      mcpSpec("vercel", "https://mcp.vercel.com", [
        ["list_projects", "List Vercel projects, frameworks, and latest deployments.", 165],
        ["get_deployment_logs", "Fetch build and runtime function logs for a deployment.", 185],
        ["list_deployments", "Inspect preview and production deployments for a project.", 160],
        ["search_vercel_docs", "Query up-to-date Vercel and Next.js documentation.", 155],
      ]),
    ],
    prerequisites: "1. Authenticate your Vercel account via OAuth when adding the plugin.",
  },
  {
    name: "wix",
    slug: "wix",
    title: "Wix",
    description:
      "Build Wix apps and headless sites, and manage Wix stores, bookings, CMS and more, with Wix CLI skills and the official Wix MCP server.",
    provider: "Wix",
    icon: "LayoutTemplate",
    tint: "text-foreground",
    capabilities: ["Skills", "MCP server", "Headless", "CMS", "CLI"],
    version: "1.2.0",
    websiteUrl: "https://dev.wix.com",
    prompts: [
      "Scaffold a Wix CLI dashboard extension and connect it to Wix Stores products",
      "Query my Wix CMS collection schema and generate typed SDK client code",
      "Set up a Wix Headless storefront with cart and checkout APIs",
    ],
    commands: [
      {
        command: "/wix",
        description: "Build Wix apps, headless storefronts, and CMS integrations using Wix CLI skills and Wix MCP.",
        tokens: 202,
      },
      {
        command: "/wix-headless",
        description: "Integrate Wix Headless Stores, Bookings, Events, and CMS APIs into external web frameworks.",
        tokens: 184,
      },
    ],
    mcpServers: [
      mcpSpec("wix", "https://mcp.wix.com/mcp", [
        ["search_wix_docs", "Search Wix SDK, Velo, and Headless API documentation.", 170],
        ["list_sites", "List Wix sites and projects in your account.", 155],
        ["query_cms", "Inspect Wix CMS collections and data items.", 170],
      ]),
    ],
    prerequisites: "1. Sign in to your Wix developer account via OAuth in the **Accounts** tab.",
  },
  {
    name: "wordpress",
    slug: "wordpress",
    title: "WordPress",
    description:
      "Build, publish, and manage WordPress.com and Jetpack-connected sites. Draft posts, edit blocks, check traffic stats, moderate comments, and manage plugins.",
    provider: "Automattic",
    icon: "Globe",
    tint: "text-[#3858e9]",
    capabilities: ["Skills", "MCP server", "CMS", "Publishing"],
    version: "1.1.4",
    websiteUrl: "https://wordpress.com",
    prompts: [
      "Draft a new WordPress blog post from our release notes using Gutenberg blocks",
      "Check last 30 days of traffic stats and top referrers on my WordPress site",
      "Review pending comments and flag spam across recent posts",
    ],
    commands: [
      {
        command: "/wordpress",
        description: "Draft posts, edit Gutenberg blocks, inspect Jetpack stats, moderate comments, and manage WordPress plugins.",
        tokens: 196,
      },
    ],
    mcpServers: [
      mcpSpec("wordpress", "https://public-api.wordpress.com/mcp", [
        ["list_posts", "List published, draft, and scheduled WordPress posts.", 160],
        ["create_post", "Create or update a WordPress post with Gutenberg block markup.", 185],
        ["get_site_stats", "Fetch Jetpack traffic, views, and top referrer metrics.", 155],
        ["moderate_comments", "List and approve, reply to, or trash site comments.", 150],
      ]),
    ],
    prerequisites: "1. Connect your WordPress.com or Jetpack-enabled site via OAuth in the **Accounts** tab.",
  },
];

// ─── Shelf 7: Developer Tools (36 plugins: 6 preview + 30 more) ───

const DEVELOPER_TOOLS_SPECS: readonly PluginSpecInput[] = [
  {
    name: "arize-ax",
    slug: "arize-ax",
    title: "Arize AX",
    description:
      "Query Arize AX projects, traces, datasets, and experiments, with skills for tracing, evals, and prompt optimization.",
    provider: "Arize AI",
    icon: "Activity",
    tint: "text-[#a855f7]",
    capabilities: ["Skills", "MCP server", "Tracing", "Evals"],
    version: "1.1.0",
    websiteUrl: "https://arize.com",
    prompts: [
      "Inspect failed LLM traces from the last 24 hours in my Arize AX project",
      "Set up OpenTelemetry tracing and evaluator datasets for our agent pipeline",
      "Compare prompt experiment accuracy scores across our last two Arize AX runs",
    ],
    commands: [
      { command: "/arize-ax", description: "Query Arize AX traces, spans, datasets, and evaluation experiments.", tokens: 198 },
      { command: "/arize-evals", description: "Design LLM-as-a-judge evaluators and prompt optimization loops in Arize AX.", tokens: 182 },
    ],
    mcpServers: [
      mcpSpec("arize-ax", "https://mcp.arize.com/mcp", [
        ["list_projects", "List Arize AX projects and active trace streams.", 155],
        ["query_traces", "Filter LLM spans by latency, status, token count, or attribute.", 185],
        ["list_experiments", "Inspect evaluation datasets and prompt experiment results.", 170],
      ]),
    ],
  },
  {
    name: "auth0",
    slug: "auth0",
    title: "Auth0",
    description:
      "Add Auth0 authentication to any app: login, MFA, SSO, Organizations, RBAC, custom domains, and branding. Debug auth errors and migrate from other providers.",
    provider: "Auth0",
    icon: "ShieldCheck",
    tint: "text-foreground",
    capabilities: ["Skills", "Auth", "SSO", "MFA", "RBAC"],
    version: "1.3.0",
    websiteUrl: "https://auth0.com/docs",
    prompts: [
      "Add Auth0 Universal Login with PKCE and RBAC permissions to our React + Node app",
      "Configure enterprise SAML SSO and Organizations for B2B multi-tenancy in Auth0",
      "Debug an invalid_grant callback error in our Auth0 integration",
    ],
    commands: [
      { command: "/auth0", description: "Implement Auth0 login, MFA, SSO, Organizations, RBAC, and troubleshoot auth flows.", tokens: 214 },
      { command: "/auth0-migrate", description: "Plan and execute user migration from Firebase, Cognito, or custom auth to Auth0.", tokens: 186 },
    ],
  },
  {
    name: "base44",
    slug: "base44",
    title: "Base44",
    description:
      "Build and deploy Base44 full-stack apps: CLI project management, JavaScript/TypeScript SDK development, and production troubleshooting skills.",
    provider: "Base44",
    icon: "Blocks",
    tint: "text-[#f97316]",
    capabilities: ["Skills", "CLI", "SDK", "Full-stack"],
    version: "1.1.2",
    websiteUrl: "https://base44.com",
    prompts: [
      "Initialize a new Base44 full-stack project with entity schemas and auth rules",
      "Add typed Base44 SDK queries and backend functions to our frontend",
      "Troubleshoot a production deployment issue using the Base44 CLI",
    ],
    commands: [
      { command: "/base44", description: "Build, configure, and deploy full-stack apps with the Base44 CLI and TypeScript SDK.", tokens: 194 },
    ],
  },
  {
    name: "better-stack",
    slug: "better-stack",
    title: "Better Stack",
    description:
      "Investigate incidents, check who's on call, and query logs, metrics, traces, errors and RUM in Better Stack. Build dashboards and manage uptime monitors.",
    provider: "Better Stack",
    icon: "Bell",
    tint: "text-foreground",
    capabilities: ["Skills", "MCP server", "Incidents", "Logs", "Uptime"],
    version: "1.2.0",
    websiteUrl: "https://betterstack.com",
    prompts: [
      "Check who is currently on call and summarize open Better Stack incidents",
      "Query production error logs in Better Stack for 500 spikes over the last hour",
      "Create an uptime monitor and status page alert for our API health endpoint",
    ],
    commands: [
      { command: "/better-stack", description: "Investigate incidents, query logs/traces/metrics, and manage uptime monitors in Better Stack.", tokens: 202 },
    ],
    mcpServers: [
      mcpSpec("better-stack", "https://mcp.betterstack.com/mcp", [
        ["list_incidents", "List open and recent Better Stack incidents with timelines.", 165],
        ["get_on_call", "Check current on-call schedules and escalation policies.", 145],
        ["query_logs", "Run SQL/ClickHouse log and trace queries against Better Stack Telemetry.", 190],
        ["list_monitors", "Inspect uptime monitors, latency checks, and heartbeats.", 155],
      ]),
    ],
  },
  {
    name: "browserbase",
    slug: "browserbase",
    title: "Browserbase",
    description:
      "Give your agent a real browser: navigate, click, type, screenshot, and extract data from any site, locally or on Browserbase cloud browsers.",
    provider: "Browserbase",
    icon: "AppWindow",
    tint: "text-[#f93a23]",
    capabilities: ["Skills", "MCP server", "Browser", "Automation"],
    version: "1.2.4",
    websiteUrl: "https://www.browserbase.com",
    prompts: [
      "Launch a Browserbase cloud session to verify our checkout flow end-to-end",
      "Extract structured pricing tables from a JS-rendered page using Stagehand",
      "Take responsive screenshots of our staging app across desktop and mobile viewports",
    ],
    commands: [
      { command: "/browserbase", description: "Automate real cloud or local browsers to navigate, click, screenshot, and extract structured data.", tokens: 196 },
    ],
    mcpServers: [
      mcpSpec("browserbase", "https://mcp.browserbase.com/mcp", [
        ["browser_navigate", "Open a URL in a managed Browserbase cloud browser session.", 160],
        ["browser_act", "Perform natural-language clicks, typing, and form interactions.", 175],
        ["browser_extract", "Extract structured JSON data from the rendered DOM.", 180],
        ["browser_screenshot", "Capture full-page or viewport screenshots.", 145],
      ]),
    ],
  },
  {
    name: "clerk",
    slug: "clerk",
    title: "Clerk",
    description:
      "Add authentication and user management with Clerk. Skills for setup, frameworks, organizations, billing, webhooks, and testing, plus the Clerk MCP server.",
    provider: "Clerk",
    icon: "Fingerprint",
    tint: "text-[#6c47ff]",
    capabilities: ["Skills", "MCP server", "Auth", "Organizations", "Billing"],
    version: "1.4.0",
    websiteUrl: "https://clerk.com/docs",
    prompts: [
      "Add Clerk authentication middleware and sign-in components to our Next.js app",
      "Set up Clerk Organizations with role-based permissions and webhook sync",
      "Write Playwright auth tests using Clerk testing tokens",
    ],
    commands: [
      { command: "/clerk", description: "Set up Clerk authentication, Organizations, billing, webhooks, and automated auth testing.", tokens: 210 },
      { command: "/clerk-webhooks", description: "Implement verified Svix webhook handlers syncing Clerk users and orgs to your DB.", tokens: 176 },
    ],
    mcpServers: [
      mcpSpec("clerk", "https://mcp.clerk.com/mcp", [
        ["search_clerk_docs", "Search up-to-date Clerk SDK and framework guides.", 165],
        ["get_sdk_reference", "Fetch exact Clerk hook, middleware, and backend API signatures.", 170],
      ], { noSignInNeeded: true }),
    ],
  },
  {
    name: "coderabbit",
    slug: "coderabbit",
    title: "CodeRabbit",
    description:
      "CodeRabbit is the governance and control layer for agentic software development helping developers trust AI written code.",
    provider: "CodeRabbit",
    icon: "ShieldCheck",
    tint: "text-[#ff570a]",
    capabilities: ["Skills", "CLI", "Code Review", "Governance"],
    version: "1.2.0",
    websiteUrl: "https://coderabbit.ai",
    prompts: [
      "Run a CodeRabbit review on my uncommitted changes and fix critical findings",
      "Configure .coderabbit.yaml path-specific review rules for our backend services",
      "Summarize unresolved CodeRabbit PR comments and apply safe fixes",
    ],
    commands: [
      { command: "/coderabbit", description: "Run local CodeRabbit code reviews, enforce governance rules, and resolve PR review findings.", tokens: 192 },
    ],
  },
  {
    name: "context7",
    slug: "context7",
    title: "Context7",
    description:
      "Up-to-date documentation lookup. Pull version-specific documentation and code examples directly from source repositories into your coding agent's context.",
    provider: "Upstash",
    icon: "BookOpen",
    tint: "text-[#22c55e]",
    capabilities: ["Skills", "MCP server", "Documentation"],
    version: "1.3.0",
    websiteUrl: "https://context7.com",
    repositoryUrl: "https://github.com/upstash/context7",
    prompts: [
      "Look up the latest React Router v7 loader and action docs via Context7",
      "Fetch version-specific Tailwind CSS v4 @theme configuration examples",
      "Check current Drizzle ORM Postgres migration APIs before editing schema.ts",
    ],
    commands: [
      { command: "/context7", description: "Resolve library IDs and pull up-to-date version-specific docs and code examples via Context7 MCP.", tokens: 184 },
    ],
    mcpServers: [
      mcpSpec("context7", "https://mcp.context7.com/mcp", [
        ["resolve-library-id", "Resolve a package or framework name into a Context7 library identifier.", 145],
        ["get-library-docs", "Fetch version-pinned documentation snippets and API examples.", 185],
      ], { noSignInNeeded: true }),
    ],
  },
  {
    name: "crowdstrike-falcon",
    slug: "crowdstrike",
    title: "CrowdStrike Falcon",
    description:
      "Use the official CrowdStrike-hosted MCP server to work across Falcon: detections, cases, threat intel, SIEM, hosts, vulnerabilities, cloud, and more.",
    provider: "CrowdStrike",
    icon: "ShieldCheck",
    tint: "text-[#e01e37]",
    capabilities: ["Skills", "MCP server", "Security", "SIEM", "Threat Intel"],
    version: "1.1.0",
    websiteUrl: "https://www.crowdstrike.com",
    prompts: [
      "Triage critical Falcon detections from the last 12 hours and map affected hosts",
      "Look up threat intelligence indicators for a suspicious IP and hash in Falcon",
      "Query Spotlight vulnerabilities affecting our production Linux fleet",
    ],
    commands: [
      { command: "/crowdstrike", description: "Investigate Falcon detections, cases, hosts, Spotlight vulnerabilities, and threat intel.", tokens: 212 },
    ],
    mcpServers: [
      mcpSpec("crowdstrike-falcon", "https://mcp.crowdstrike.com/mcp", [
        ["list_detections", "Query Falcon endpoint and cloud security detections.", 180],
        ["search_hosts", "Inspect managed host posture, OS, and containment status.", 165],
        ["query_intel", "Look up threat actors, indicators, and MITRE mappings.", 175],
        ["list_vulnerabilities", "Inspect Spotlight CVE exposures across hosts.", 170],
      ]),
    ],
  },
  {
    name: "datadog",
    slug: "datadog",
    title: "Datadog",
    description:
      "Use Datadog directly through a preconfigured Datadog MCP server. Query logs, metrics, traces, dashboards, and more through natural conversation.",
    provider: "Datadog",
    icon: "Activity",
    tint: "text-[#632ca6]",
    capabilities: ["Skills", "MCP server", "OAuth", "Logs", "Metrics", "APM"],
    mcpPreset: "datadog",
    version: "1.4.0",
    websiteUrl: "https://docs.datadoghq.com",
    prompts: [
      "Query Datadog APM traces for p99 latency spikes on checkout-service",
      "Check triggered Datadog monitors and pull correlated error logs",
      "Summarize CPU and memory trends across our Kubernetes cluster in Datadog",
    ],
    commands: [
      { command: "/datadog", description: "Query Datadog logs, metrics, APM traces, monitors, incidents, and dashboards.", tokens: 206 },
    ],
    mcpServers: [
      mcpSpec("datadog", "https://mcp.datadoghq.com/api/unstable/mcp-server/mcp", [
        ["search_logs", "Search Datadog log pipelines with service, status, and time filters.", 180],
        ["query_metrics", "Run timeseries metric queries across Datadog infrastructure and APM.", 185],
        ["list_monitors", "List triggered, alerted, or muted Datadog monitors.", 160],
        ["search_traces", "Inspect distributed APM spans and error traces.", 185],
      ]),
    ],
  },
  {
    name: "dynatrace",
    slug: "dynatrace",
    title: "Dynatrace",
    description:
      "Investigate production issues with real Dynatrace data: problems and root causes, logs, metrics, traces, and vulnerabilities, via skills and the MCP server.",
    provider: "Dynatrace",
    icon: "Activity",
    tint: "text-[#1496ff]",
    capabilities: ["Skills", "MCP server", "Observability", "DQL"],
    version: "1.2.0",
    websiteUrl: "https://www.dynatrace.com",
    prompts: [
      "Inspect active Davis AI problems in Dynatrace and trace their root cause",
      "Run a DQL query against Dynatrace Grail logs for payment timeouts",
      "Review high-severity runtime vulnerabilities detected by Dynatrace",
    ],
    commands: [
      { command: "/dynatrace", description: "Investigate Dynatrace problems, Grail DQL logs/metrics, traces, and runtime vulnerabilities.", tokens: 204 },
    ],
    mcpServers: [
      mcpSpec("dynatrace", "https://mcp.dynatrace.com/mcp", [
        ["list_problems", "Fetch active Dynatrace Davis AI problems and root-cause trees.", 175],
        ["execute_dql", "Run Dynatrace Query Language queries across Grail logs, metrics, and spans.", 195],
        ["list_vulnerabilities", "Inspect runtime application security vulnerabilities.", 165],
      ]),
    ],
  },
  {
    name: "endor-labs-agent-kit",
    slug: "endor-labs-agent-kit",
    title: "Endor Labs Agent Kit",
    description:
      "Packaged workflows for SCA remediation, AI SAST triage, CI/CD posture, malware response, findings review, Endor Labs setup, and more.",
    provider: "Endor Labs",
    icon: "ShieldCheck",
    tint: "text-[#22c55e]",
    capabilities: ["Skills", "SCA", "SAST", "Supply Chain"],
    version: "1.1.0",
    websiteUrl: "https://www.endorlabs.com",
    prompts: [
      "Triage reachable SCA vulnerabilities in this repository and propose minimal upgrades",
      "Audit our GitHub Actions workflows for CI/CD supply-chain posture risks",
      "Review Endor Labs AI SAST findings and filter out unreachable false positives",
    ],
    commands: [
      { command: "/endor-sca-remediate", description: "Prioritize reachable dependency vulnerabilities and generate safe upgrade plans.", tokens: 188 },
      { command: "/endor-sast-triage", description: "Triage Endor Labs AI SAST findings with exploitability context.", tokens: 176 },
    ],
  },
  {
    name: "exabeam-agentic-soc",
    slug: "soc",
    title: "Exabeam Agentic SOC",
    description:
      "Triage Exabeam New-Scale alerts and cases end to end: gather the evidence, map MITRE, reach a verdict, and record it behind an approval step.",
    provider: "Exabeam",
    icon: "ShieldCheck",
    tint: "text-[#22c55e]",
    capabilities: ["Skills", "MCP server", "SOC", "MITRE ATT&CK"],
    version: "1.0.4",
    websiteUrl: "https://www.exabeam.com",
    prompts: [
      "Triage open high-risk Exabeam New-Scale cases and map MITRE ATT&CK tactics",
      "Gather user behavior timeline evidence for alert EXA-4092 before verdict approval",
      "Summarize suspicious lateral movement sessions from the last 24 hours",
    ],
    commands: [
      { command: "/soc", description: "Triage Exabeam New-Scale SOC alerts, collect evidence, map MITRE ATT&CK, and draft verdicts.", tokens: 204 },
    ],
    mcpServers: [
      mcpSpec("exabeam-soc", "https://mcp.exabeam.com/mcp", [
        ["list_cases", "List open Exabeam New-Scale SOC cases and risk scores.", 165],
        ["get_case_evidence", "Retrieve correlated events, entities, and session timelines.", 185],
        ["record_verdict", "Record an analyst-approved triage verdict on a case.", 160],
      ]),
    ],
  },
  {
    name: "expo",
    slug: "expo",
    title: "Expo",
    description:
      "Develop, verify, deploy, and monitor mobile apps with Expo and React Native, from Expo docs to EAS builds, TestFlight, and app stores.",
    provider: "Expo",
    icon: "Smartphone",
    tint: "text-foreground",
    capabilities: ["Skills", "MCP server", "React Native", "EAS", "Mobile"],
    version: "1.3.0",
    websiteUrl: "https://docs.expo.dev",
    prompts: [
      "Configure Expo Router v4 typed routes and native tabs for iOS and Android",
      "Inspect our latest failed EAS Build logs and fix the iOS CocoaPods error",
      "Set up EAS Submit and OTA updates with expo-updates for TestFlight",
    ],
    commands: [
      { command: "/expo", description: "Build, debug, and ship React Native apps with Expo Router, native modules, and EAS Build/Submit.", tokens: 214 },
      { command: "/eas-build", description: "Configure eas.json profiles, diagnose native build logs, and ship OTA updates.", tokens: 186 },
    ],
    mcpServers: [
      mcpSpec("expo", "https://mcp.expo.dev/mcp", [
        ["search_expo_docs", "Search up-to-date Expo SDK, Router, and EAS documentation.", 170],
        ["list_eas_builds", "Inspect EAS Build statuses, artifacts, and error logs.", 180],
        ["check_packages", "Verify Expo SDK package version compatibility.", 155],
      ]),
    ],
  },
  {
    name: "grafana-cloud",
    slug: "grafana-cloud-mcp",
    title: "Grafana Cloud",
    description:
      "Query Grafana Cloud metrics, logs, traces and profiles, manage dashboards, alerts and incidents, and ask Grafana Assistant through the hosted MCP server.",
    provider: "Grafana Labs",
    icon: "Activity",
    tint: "text-[#f46800]",
    capabilities: ["Skills", "MCP server", "Prometheus", "Loki", "Tempo"],
    version: "1.3.1",
    websiteUrl: "https://grafana.com/docs/grafana-cloud/",
    repositoryUrl: "https://github.com/grafana/mcp-grafana",
    prompts: [
      "Run a PromQL query in Grafana Cloud for error rate by route over the last 6 hours",
      "Search Loki logs in Grafana Cloud for timeout exceptions and link Tempo traces",
      "Inspect firing Grafana alert rules and suggest dashboard panels",
    ],
    commands: [
      { command: "/grafana-cloud", description: "Query Prometheus, Loki, Tempo, Pyroscope, dashboards, and alerts via Grafana Cloud MCP.", tokens: 216 },
    ],
    mcpServers: [
      mcpSpec("grafana-cloud", "https://mcp.grafana.com/mcp", [
        ["query_prometheus", "Execute PromQL instant and range queries.", 180],
        ["query_loki_logs", "Run LogQL queries against Grafana Cloud Loki.", 180],
        ["get_dashboard", "Inspect or generate Grafana dashboard JSON panels.", 170],
        ["list_alert_rules", "Review firing alerts and Grafana Incident status.", 160],
      ]),
    ],
  },
  {
    name: "harness",
    slug: "harness",
    title: "Harness",
    description:
      "Build and debug pipelines, manage deployments, investigate security findings, and operate Harness with connected tools and reusable workflow skills.",
    provider: "Harness",
    icon: "Workflow",
    tint: "text-[#00ade4]",
    capabilities: ["Skills", "MCP server", "CI/CD", "Deployments"],
    version: "1.1.0",
    websiteUrl: "https://developer.harness.io",
    prompts: [
      "Inspect the last failed Harness CI/CD pipeline execution and identify the root cause",
      "Generate a canary deployment pipeline YAML with automated verification in Harness",
      "Review STO security test findings blocking our production release",
    ],
    commands: [
      { command: "/harness", description: "Create and debug Harness CI/CD pipelines, deployments, feature flags, and STO findings.", tokens: 204 },
    ],
    mcpServers: [
      mcpSpec("harness", "https://mcp.harness.io/mcp", [
        ["list_pipelines", "List Harness pipelines and recent execution statuses.", 165],
        ["get_execution_logs", "Fetch stage and step logs for failed pipeline runs.", 180],
        ["list_sto_findings", "Inspect Security Testing Orchestration scan findings.", 165],
      ]),
    ],
  },
  {
    name: "incident-io",
    slug: "incident-io",
    title: "incident.io",
    description:
      "Respond to and investigate incidents, manage on-call schedules and escalations, and write runbooks and skills. Bundles the official incident.io MCP server.",
    provider: "incident.io",
    icon: "Bell",
    tint: "text-[#f25533]",
    capabilities: ["Skills", "MCP server", "Incidents", "On-call", "Runbooks"],
    version: "1.2.0",
    websiteUrl: "https://incident.io",
    prompts: [
      "Summarize all active SEV1/SEV2 incidents in incident.io and current owners",
      "Draft a post-incident review and follow-up actions from incident INC-412",
      "Check who is on call for the payments escalation path this weekend",
    ],
    commands: [
      { command: "/incident-io", description: "Investigate incidents, query on-call schedules, draft postmortems, and write runbooks.", tokens: 198 },
    ],
    mcpServers: [
      mcpSpec("incident-io", "https://mcp.incident.io/mcp", [
        ["list_incidents", "List active and recent incidents with severities and timelines.", 170],
        ["get_incident_timeline", "Read incident updates, roles, and linked alerts.", 175],
        ["list_schedules", "Check on-call shifts and escalation paths.", 155],
      ]),
    ],
  },
  {
    name: "keenable",
    slug: "keenable",
    title: "Keenable",
    description:
      "Search the web and read any page as clean markdown with Keenable, a search engine built for AI agents. Keyless: no signup or API key needed.",
    provider: "Keenable",
    icon: "Search",
    tint: "text-[#2563eb]",
    capabilities: ["Skills", "MCP server", "Web Search", "Keyless"],
    version: "1.0.2",
    websiteUrl: "https://keenable.ai",
    prompts: [
      "Search the live web with Keenable for the latest PostgreSQL 18 release notes",
      "Fetch and read this documentation page as clean markdown via Keenable",
      "Compare three open-source vector database benchmarks published this year",
    ],
    commands: [
      { command: "/keenable", description: "Keyless web search and clean Markdown page extraction built for AI agents.", tokens: 172 },
    ],
    mcpServers: [
      mcpSpec("keenable", "https://mcp.keenable.ai/mcp", [
        ["search_web", "Search the live web for agent-ready ranked results.", 155],
        ["read_page", "Fetch any public URL as clean Markdown.", 150],
      ], { authBadge: "NONE", noSignInNeeded: true }),
    ],
  },
  {
    name: "keenable-select",
    slug: "keenable-select",
    title: "Keenable SELECT",
    description:
      "Ask a question of the live web and get a table back. Keenable SELECT runs many searches, reads the pages and extracts the fields you need in one call. Sign in with a Keenable account.",
    provider: "Keenable",
    icon: "Search",
    tint: "text-[#2563eb]",
    capabilities: ["Skills", "MCP server", "Structured Extraction", "Research"],
    version: "1.0.3",
    websiteUrl: "https://keenable.ai/select",
    prompts: [
      "Build a comparison table of cloud Postgres providers with pricing, regions, and branching support",
      "Extract SOC 2 Type II and HIPAA compliance status for these 10 SaaS vendors",
      "Research top EU AI Act compliance deadlines and return a structured table with sources",
    ],
    commands: [
      { command: "/keenable-select", description: "Run multi-source live web research and return structured tables with verified citations.", tokens: 186 },
    ],
    mcpServers: [
      mcpSpec("keenable-select", "https://select.mcp.keenable.ai/mcp", [
        ["select_table", "Execute parallel web searches and extract a typed table with source URLs.", 195],
      ]),
    ],
  },
  {
    name: "leapwork-play",
    slug: "leapwork-play",
    title: "Leapwork Play",
    description:
      "Create, run and debug Leapwork Play tests and runlists, build agents, and hand work to Play's AI workflows.",
    provider: "Leapwork",
    icon: "Play",
    tint: "text-[#06b6d4]",
    capabilities: ["Skills", "MCP server", "QA", "Test Automation"],
    version: "1.0.5",
    websiteUrl: "https://www.leapwork.com",
    prompts: [
      "Run the nightly checkout regression runlist in Leapwork Play and summarize failures",
      "Create a new end-to-end Play test covering user signup and password reset",
      "Debug the flaky login locator failure from our latest Leapwork Play run",
    ],
    commands: [
      { command: "/leapwork-play", description: "Author, run, and debug Leapwork Play test flows and runlists.", tokens: 188 },
    ],
    mcpServers: [
      mcpSpec("leapwork-play", "https://mcp.leapwork.com/mcp", [
        ["list_runlists", "List Leapwork Play tests and scheduled runlists.", 155],
        ["run_test", "Trigger a Play test or runlist and monitor results.", 175],
        ["get_run_report", "Inspect step-by-step failure screenshots and logs.", 170],
      ]),
    ],
  },
  {
    name: "mongodb-atlas",
    slug: "mongodb-atlas",
    title: "MongoDB Atlas (Managed MCP)",
    description:
      "Official plugin for MongoDB Atlas (hosted MCP Server + Skills). Connect to the MongoDB-hosted Atlas MCP server, explore data, manage collections, optimize queries, and implement best practices.",
    provider: "MongoDB",
    icon: "Database",
    tint: "text-[#00ed64]",
    capabilities: ["Skills", "MCP server", "NoSQL", "Vector Search"],
    version: "1.3.0",
    websiteUrl: "https://www.mongodb.com/docs/atlas/",
    repositoryUrl: "https://github.com/mongodb-js/mongodb-mcp-server",
    prompts: [
      "Inspect the schema and indexes of our orders collection in MongoDB Atlas",
      "Optimize a slow aggregation pipeline using explain plans and compound indexes",
      "Set up an Atlas Vector Search index for semantic document retrieval",
    ],
    commands: [
      { command: "/mongodb-atlas", description: "Explore MongoDB Atlas clusters, optimize aggregation pipelines, manage indexes, and configure Vector Search.", tokens: 218 },
    ],
    mcpServers: [
      mcpSpec("mongodb-atlas", "https://mcp.mongodb.com/mcp", [
        ["list_collections", "List databases, collections, and inferred document schemas.", 165],
        ["aggregate", "Run read-only aggregation pipelines and explain plans.", 190],
        ["list_indexes", "Inspect standard, compound, and Atlas Search/Vector indexes.", 165],
        ["atlas_clusters", "Inspect MongoDB Atlas cluster tiers, regions, and metrics.", 160],
      ]),
    ],
  },
  {
    name: "neo4j",
    slug: "neo4j",
    title: "Neo4j",
    description:
      "Agent skills for Neo4j graph database — write Cypher queries, design graph models, use drivers, run imports, build GraphRAG pipelines, run GDS algorithms, and manage Aura instances.",
    provider: "Neo4j",
    icon: "Database",
    tint: "text-[#018bff]",
    capabilities: ["Skills", "Cypher", "GraphRAG", "Aura"],
    version: "1.2.0",
    websiteUrl: "https://neo4j.com/docs/",
    prompts: [
      "Design a Neo4j graph data model and Cypher constraints for our fraud detection domain",
      "Build a GraphRAG retrieval pipeline combining vector indexes with Cypher traversal",
      "Optimize this multi-hop Cypher query and add appropriate range indexes",
    ],
    commands: [
      { command: "/neo4j", description: "Design Neo4j graph models, write Cypher queries, build GraphRAG pipelines, and manage Aura.", tokens: 212 },
      { command: "/neo4j-cypher", description: "Write, profile, and tune Cypher queries and GDS graph algorithms.", tokens: 184 },
    ],
  },
  {
    name: "parallel",
    slug: "parallel",
    title: "Parallel",
    description:
      "Search the live web and fetch page content with Parallel's hosted MCP server. Free access with no Parallel account, API key, or Parallel CLI required.",
    provider: "Parallel Web Systems",
    icon: "Globe",
    tint: "text-foreground",
    capabilities: ["MCP server", "Web Search", "Free"],
    version: "1.0.2",
    websiteUrl: "https://parallel.ai",
    repositoryUrl: "https://github.com/parallel-web/parallel-antigravity-plugin",
    prompts: [
      "Use Parallel to find the upgrade guide for this project's main framework and tell me what we'd need to change.",
      "Use Parallel to find official docs and examples for the feature we're building. Match the versions in this project.",
      "Use Parallel to look up this error in official docs and GitHub issues, then suggest a fix with sources.",
    ],
    commands: [],
    mcpServers: [
      mcpSpec("parallel", "https://mcp.parallel.ai/mcp", [
        ["web_search", "Search the live web with objective-driven ranking.", 155],
        ["web_fetch", "Fetch and read clean page content from target URLs.", 150],
      ], { authBadge: "NONE", noSignInNeeded: true }),
    ],
    overviewDoc: {
      heading: "Parallel for Antigravity",
      lead: "Search the web and read pages from Antigravity with Parallel. This plugin provides `web_search` and `web_fetch` through Parallel MCP. No Parallel account, API key, or Parallel CLI is required.",
      sections: [
        {
          heading: "Install",
          body: [
            "With the [Antigravity CLI](https://antigravity.google/docs/cli) installed:",
            "```bash",
            "agy plugin install https://github.com/parallel-web/parallel-antigravity-plugin",
            "agy plugin list --json",
            "```",
            "Rerun the install command and start a new Antigravity session to update an existing CLI installation. Antigravity may ask you to approve tool calls.",
          ].join("\n"),
        },
        {
          heading: "Install from a local checkout",
          body: [
            "```bash",
            "git clone https://github.com/parallel-web/parallel-antigravity-plugin.git parallel",
            "cd parallel",
            "agy plugin validate . --strict",
            "agy plugin install .",
            "agy plugin list --json",
            "```",
            "The plugin is named `parallel` and contains one MCP server. It does not include skills, agents, or hooks. If you already have a separate Parallel MCP connection, keep only one enabled to avoid duplicate tools.",
          ].join("\n"),
        },
      ],
    },
  },
  {
    name: "pingone",
    slug: "ping-identity-pingone",
    title: "PingOne",
    description:
      "Agent plugin for PingOne multi-tenant. Includes skills and a remote MCP server that lets AI agents configure and monitor your PingOne environments.",
    provider: "Ping Identity",
    icon: "ShieldCheck",
    tint: "text-[#b3282d]",
    capabilities: ["Skills", "MCP server", "IAM", "SSO"],
    version: "1.1.0",
    websiteUrl: "https://docs.pingidentity.com",
    prompts: [
      "Audit OIDC application configurations and MFA policies in my PingOne staging environment",
      "Create a new PingOne worker app role with least-privilege scopes",
      "Inspect recent authentication failure events in PingOne audit logs",
    ],
    commands: [
      { command: "/pingone", description: "Configure, audit, and monitor PingOne multi-tenant IAM environments via MCP.", tokens: 196 },
    ],
    mcpServers: [
      mcpSpec("pingone", "https://mcp.pingidentity.com/mcp", [
        ["list_environments", "List PingOne environments and tenant configurations.", 160],
        ["list_applications", "Inspect OIDC/SAML applications and token policies.", 170],
        ["query_audit_events", "Search PingOne authentication and admin audit logs.", 175],
      ]),
    ],
  },
  {
    name: "postman",
    slug: "postman",
    title: "Postman",
    description:
      "Equip your agent with specialized Postman skills for the complete API lifecycle. Discover, design, test, document, mock, monitor, and improve APIs through agent-friendly, filesystem-first workflows.",
    provider: "Postman",
    icon: "Send",
    tint: "text-[#ff6c37]",
    capabilities: ["Skills", "API Testing", "OpenAPI", "Collections"],
    version: "1.3.0",
    websiteUrl: "https://learning.postman.com",
    prompts: [
      "Generate a Postman collection and automated contract tests from our OpenAPI 3.1 spec",
      "Run our API regression collection via Postman CLI and report failing assertions",
      "Design mock server responses and environment variables for local frontend dev",
    ],
    commands: [
      { command: "/postman", description: "Design, test, mock, document, and monitor APIs with filesystem-first Postman workflows.", tokens: 206 },
      { command: "/postman-tests", description: "Generate comprehensive Postman assertion scripts and CI test runners.", tokens: 178 },
    ],
  },
  {
    name: "qodo",
    slug: "qodo",
    title: "Qodo",
    description:
      "Set up Qodo, explore code and repository history, review local changes, and resolve pull-request findings directly from your agent.",
    provider: "Qodo",
    icon: "Code2",
    tint: "text-[#7952f5]",
    capabilities: ["Skills", "Code Review", "PR Quality", "Testing"],
    version: "1.1.4",
    websiteUrl: "https://www.qodo.ai",
    prompts: [
      "Review my current git diff with Qodo and flag edge-case bugs or missing tests",
      "Explore repository history to see why the retry middleware was written this way",
      "Address all open Qodo PR review suggestions on this branch",
    ],
    commands: [
      { command: "/qodo", description: "Review local diffs, explore repository history, and resolve Qodo PR findings.", tokens: 192 },
    ],
  },
  {
    name: "scandit-sdk",
    slug: "scandit-sdk",
    title: "Scandit SDK",
    description:
      "Skills for integrating the Scandit Data Capture SDK: product selection, docs and implementation guides for barcode scanning, ID capture and smart label capture.",
    provider: "Scandit",
    icon: "ScanLine",
    tint: "text-foreground",
    capabilities: ["Skills", "Barcode", "ID Capture", "Mobile SDK"],
    version: "1.0.4",
    websiteUrl: "https://docs.scandit.com",
    prompts: [
      "Integrate Scandit SparkScan barcode scanning into our React Native inventory screen",
      "Configure Scandit ID Capture for driver's license and passport verification",
      "Compare MatrixScan vs Smart Label Capture for retail shelf auditing",
    ],
    commands: [
      { command: "/scandit-sdk", description: "Integrate Scandit Data Capture SDK for barcode scanning, ID capture, and smart labels.", tokens: 194 },
    ],
  },
  {
    name: "sentinelone-purple-ai",
    slug: "sentinelone-purple-mcp",
    title: "SentinelOne Purple AI",
    description:
      "Query your SentinelOne Singularity Console through a self-hosted, read-only Purple AI MCP server. Requires an active console deployment, your console URL, and an API token.",
    provider: "SentinelOne",
    icon: "ShieldCheck",
    tint: "text-[#6b21a8]",
    capabilities: ["Skills", "MCP server", "Security", "EDR"],
    version: "1.0.5",
    websiteUrl: "https://www.sentinelone.com",
    prompts: [
      "Ask Purple AI to summarize suspicious PowerShell executions over the last 24 hours",
      "Query active SentinelOne threats and list affected endpoints and file hashes",
      "Run a Deep Visibility hunt for outbound connections to newly registered domains",
    ],
    commands: [
      { command: "/sentinelone-purple-ai", description: "Query SentinelOne Singularity Console threats, endpoints, and Deep Visibility via Purple AI MCP.", tokens: 198 },
    ],
    mcpServers: [
      mcpSpec("sentinelone-purple", "https://console.sentinelone.net/mcp", [
        ["purple_ai_query", "Run natural-language security hunts via Purple AI.", 185],
        ["list_threats", "Inspect active and mitigated Singularity endpoint threats.", 170],
        ["list_agents", "Check endpoint agent health, OS, and network status.", 160],
      ], { authBadge: "BEARER" }),
    ],
    prerequisites: "1. Provide your SentinelOne Console URL and read-only API token when configuring the MCP server.",
  },
  {
    name: "sentry",
    slug: "sentry",
    title: "Sentry",
    description:
      "Set up Sentry monitoring, investigate production errors, and configure alerts and releases with expert skills and live context from your Sentry projects.",
    provider: "Sentry",
    icon: "Bug",
    tint: "text-[#7553ff]",
    capabilities: ["Skills", "MCP server", "OAuth", "Error Tracking", "Tracing"],
    mcpPreset: "sentry",
    version: "1.4.2",
    websiteUrl: "https://docs.sentry.io",
    prompts: [
      "Inspect the top 5 unresolved Sentry issues in production and propose fixes",
      "Trace the root cause of Sentry issue PROJ-842 with stack trace and breadcrumbs",
      "Configure source maps and release tracking for our Vite + Tauri build in Sentry",
    ],
    commands: [
      { command: "/sentry", description: "Investigate Sentry production errors, trace root causes, and configure SDK monitoring and releases.", tokens: 210 },
      { command: "/sentry-setup", description: "Instrument Sentry SDK, performance tracing, and source map uploads for your framework.", tokens: 180 },
    ],
    mcpServers: [
      mcpSpec("sentry", "https://mcp.sentry.dev/mcp", [
        ["search_issues", "Search Sentry issues by project, environment, release, or query.", 175],
        ["get_issue_details", "Inspect full stack traces, breadcrumbs, tags, and user impact.", 190],
        ["list_releases", "Check release health, crash-free sessions, and regressions.", 160],
      ]),
    ],
  },
  {
    name: "sonarqube",
    slug: "sonarqube",
    title: "sonarqube",
    description:
      "SonarQube is the AI code quality and security verification platform used by millions of developers to catch bugs, vulnerabilities, and leaked secrets across 7,500+ issue rules.",
    provider: "SonarSource",
    icon: "ShieldCheck",
    tint: "text-[#4e9bcd]",
    capabilities: ["Skills", "MCP server", "Code Quality", "SAST", "Secrets"],
    version: "1.2.0",
    websiteUrl: "https://docs.sonarsource.com",
    prompts: [
      "Check the SonarQube Quality Gate status for our current pull request",
      "List open security hotspots and high-severity bugs in this repo and fix them",
      "Scan modified files for leaked secrets and code smells using SonarQube rules",
    ],
    commands: [
      { command: "/sonarqube", description: "Inspect SonarQube Quality Gates, security hotspots, bugs, and remediate code quality findings.", tokens: 204 },
    ],
    mcpServers: [
      mcpSpec("sonarqube", "https://mcp.sonarsource.com/mcp", [
        ["get_quality_gate", "Check Quality Gate pass/fail metrics for a project or branch.", 165],
        ["search_issues", "List SonarQube bugs, vulnerabilities, and code smells by severity.", 180],
        ["list_security_hotspots", "Inspect security hotspots requiring review.", 165],
      ], { authBadge: "BEARER" }),
    ],
  },
  {
    name: "supabase",
    slug: "supabase",
    title: "Supabase",
    description:
      "Official Supabase plugin with Supabase skills and MCP access for project management, database work, auth, storage, and Postgres best practices.",
    provider: "Supabase",
    icon: "Database",
    tint: "text-[#3ecf8e]",
    capabilities: ["Skills", "MCP server", "OAuth", "Postgres", "Auth", "Edge Functions"],
    mcpPreset: "supabase",
    version: "1.5.0",
    websiteUrl: "https://supabase.com/docs",
    prompts: [
      "Inspect my Supabase Postgres schema and write a safe RLS policy migration",
      "Check Supabase Edge Function logs and debug a 500 response",
      "Run the Supabase security and performance advisors on our production project",
    ],
    commands: [
      { command: "/supabase", description: "Manage Supabase projects, Postgres migrations, RLS policies, Auth, Storage, and Edge Functions.", tokens: 218 },
      { command: "/supabase-postgres", description: "Apply Postgres indexing, RLS security, and query optimization best practices.", tokens: 192 },
    ],
    mcpServers: [
      mcpSpec("supabase", "https://mcp.supabase.com/mcp", [
        ["list_tables", "Inspect Postgres schemas, tables, columns, and RLS status.", 170],
        ["execute_sql", "Run SQL queries against your Supabase project database.", 185],
        ["apply_migration", "Apply versioned DDL migrations cleanly.", 180],
        ["get_advisors", "Check Supabase security and performance lint advisors.", 165],
      ]),
    ],
  },
  {
    name: "tavily",
    slug: "tavily",
    title: "Tavily",
    description:
      "Web search, content extraction, website crawling, URL discovery, and deep research via Tavily's hosted MCP server and skills.",
    provider: "Tavily",
    icon: "Search",
    tint: "text-[#3b82f6]",
    capabilities: ["Skills", "MCP server", "Web Search", "Crawl", "Research"],
    version: "1.1.2",
    websiteUrl: "https://docs.tavily.com",
    prompts: [
      "Run a Tavily web search for recent benchmarks on WebGPU inference in browsers",
      "Crawl our docs site with Tavily and map all broken or outdated guide URLs",
      "Extract clean structured content from these three vendor pricing pages",
    ],
    commands: [
      { command: "/tavily", description: "Run AI-optimized web search, URL extraction, site crawling, and deep research via Tavily MCP.", tokens: 190 },
    ],
    mcpServers: [
      mcpSpec("tavily", "https://mcp.tavily.com/mcp", [
        ["tavily_search", "Search the web with domain filtering and answer synthesis.", 165],
        ["tavily_extract", "Extract clean Markdown content from one or more URLs.", 160],
        ["tavily_crawl", "Crawl a website from a root URL with depth and path rules.", 175],
      ], { authBadge: "BEARER" }),
    ],
  },
  {
    name: "testmu-ai",
    slug: "testmu-ai",
    title: "TestMu AI",
    description:
      "Run, debug and triage tests on the TestMu AI cloud, plus Kane CLI for browser and mobile test automation and Rook CLI for testing AI agents.",
    provider: "TestMu AI",
    icon: "FlaskConical",
    tint: "text-[#0ea5e9]",
    capabilities: ["Skills", "CLI", "Browser Testing", "Agent Testing"],
    version: "1.0.6",
    websiteUrl: "https://www.testmu.ai",
    prompts: [
      "Run cross-browser smoke tests on TestMu AI cloud using Kane CLI",
      "Create a Rook CLI evaluation suite to test our agent's tool-calling accuracy",
      "Triage failing mobile Safari tests from the latest TestMu AI build",
    ],
    commands: [
      { command: "/testmu-ai", description: "Run and triage cloud browser/mobile tests with Kane CLI and AI agent evals with Rook CLI.", tokens: 194 },
    ],
  },
];

// ─── Shelf 8: Business (12 plugins: 6 preview + 6 more) ───

const BUSINESS_SPECS: readonly PluginSpecInput[] = [
  {
    name: "bigin",
    slug: "zoho-bigin",
    title: "Bigin",
    description:
      "Manage your Bigin CRM: review pipelines, find contacts and deals, log calls, plan follow-ups, and email customers.",
    provider: "Zoho",
    icon: "Filter",
    tint: "text-[#1fae5a]",
    capabilities: ["Skills", "MCP server", "CRM", "Pipelines"],
    version: "1.1.0",
    websiteUrl: "https://www.bigin.com",
    prompts: [
      "Review deals closing this week in my Bigin sales pipeline and flag stalled ones",
      "Log a discovery call note for Acme Corp and schedule a follow-up task",
      "Find all Bigin contacts tagged Enterprise without activity in the last 14 days",
    ],
    commands: [
      { command: "/zoho-bigin", description: "Review Bigin CRM pipelines, contacts, deals, calls, and customer follow-ups.", tokens: 190 },
    ],
    mcpServers: [
      mcpSpec("zoho-bigin", "https://mcp.bigin.com/mcp", [
        ["list_pipelines", "List Bigin CRM pipelines, stages, and deals.", 165],
        ["search_contacts", "Search customer contacts and companies.", 155],
        ["log_activity", "Log calls, tasks, and follow-up reminders on deals.", 165],
      ]),
    ],
  },
  {
    name: "databricks",
    slug: "databricks",
    title: "Databricks",
    description:
      "Databricks skills for the CLI, Apps, Lakebase, Model Serving, Lakeflow Jobs, Spark Declarative Pipelines, Declarative Automation Bundles (DABs), and classic-to-serverless migration.",
    provider: "Databricks",
    icon: "Database",
    tint: "text-[#ff3621]",
    capabilities: ["Skills", "CLI", "Lakeflow", "Spark", "DABs"],
    version: "1.4.0",
    websiteUrl: "https://docs.databricks.com",
    prompts: [
      "Scaffold a Databricks Asset Bundle (DAB) for our Lakeflow Spark Declarative Pipeline",
      "Migrate a classic Databricks workflow job to serverless compute and validate YAML",
      "Deploy a Databricks App backed by Lakebase and a Model Serving endpoint",
    ],
    commands: [
      { command: "/databricks", description: "Work with Databricks CLI, Apps, Lakebase, Model Serving, Lakeflow Jobs, and DABs.", tokens: 224 },
      { command: "/databricks-dabs", description: "Author, validate, and deploy Databricks Declarative Automation Bundles (DABs).", tokens: 186 },
      { command: "/databricks-lakeflow", description: "Build Spark Declarative Pipelines and migrate classic jobs to serverless Lakeflow.", tokens: 192 },
    ],
  },
  {
    name: "intercom",
    slug: "intercom",
    title: "Intercom",
    description:
      "Search Intercom conversations, contacts, and companies, spot support trends, and install the Intercom Messenger with secure identity verification.",
    provider: "Intercom",
    icon: "MessageCircle",
    tint: "text-foreground",
    capabilities: ["Skills", "MCP server", "Support", "Messenger"],
    version: "1.2.0",
    websiteUrl: "https://developers.intercom.com",
    prompts: [
      "Summarize the top recurring billing support issues in Intercom over the last 7 days",
      "Search Intercom conversations for enterprise customers mentioning SSO errors",
      "Add the Intercom Messenger with HMAC identity verification to our React app",
    ],
    commands: [
      { command: "/intercom", description: "Search Intercom conversations, contacts, and companies, and instrument Intercom Messenger.", tokens: 196 },
    ],
    mcpServers: [
      mcpSpec("intercom", "https://mcp.intercom.com/mcp", [
        ["search_conversations", "Search customer support conversations by tag, state, or text.", 175],
        ["get_contact", "Retrieve contact and company profiles with recent ticket history.", 160],
      ]),
    ],
  },
  {
    name: "levels-fyi",
    slug: "levels-fyi",
    title: "Levels.fyi",
    description:
      "Salaries, jobs & career advice. Levels.fyi is your career companion to ensure you get paid fairly and find jobs you'll love.",
    provider: "Levels.fyi",
    icon: "TrendingUp",
    tint: "text-[#64748b]",
    capabilities: ["Skills", "MCP server", "Compensation", "Jobs"],
    version: "1.0.4",
    websiteUrl: "https://www.levels.fyi",
    prompts: [
      "Compare Staff Software Engineer total compensation bands in San Francisco vs New York",
      "Benchmark an L5 Product Manager offer against recent verified Levels.fyi submissions",
      "Search open remote Senior AI Engineer roles with published salary ranges",
    ],
    commands: [
      { command: "/levels-fyi", description: "Query verified compensation benchmarks, level mappings, and job listings from Levels.fyi.", tokens: 178 },
    ],
    mcpServers: [
      mcpSpec("levels-fyi", "https://mcp.levels.fyi/mcp", [
        ["get_compensation", "Query median and percentile compensation by role, level, company, and location.", 170],
        ["search_jobs", "Search active job postings with level and salary range metadata.", 160],
      ]),
    ],
  },
  {
    name: "semrush",
    slug: "semrush",
    title: "Semrush",
    description:
      "SEO workflows on live Semrush data: keyword research, site audits, backlinks, competitor, traffic and market analytics, PPC, and AI brand visibility.",
    provider: "Semrush",
    icon: "Search",
    tint: "text-[#ff642d]",
    capabilities: ["Skills", "MCP server", "SEO", "Analytics", "PPC"],
    version: "1.2.1",
    websiteUrl: "https://www.semrush.com",
    prompts: [
      "Run a keyword gap analysis comparing our domain against our top two competitors",
      "Inspect backlink growth, organic traffic trends, and AI brand visibility in Semrush",
      "Audit high-intent commercial keywords with low difficulty for our next launch",
    ],
    commands: [
      { command: "/semrush", description: "Run live Semrush keyword research, competitor gap analysis, site audits, and AI visibility reports.", tokens: 204 },
    ],
    mcpServers: [
      mcpSpec("semrush", "https://mcp.semrush.com/mcp", [
        ["keyword_overview", "Fetch search volume, keyword difficulty, intent, and CPC.", 175],
        ["domain_analytics", "Inspect organic traffic, top keywords, and competitor overlap.", 180],
        ["backlinks_overview", "Analyze authority score, referring domains, and anchor text.", 165],
      ]),
    ],
  },
  {
    name: "stripe",
    slug: "stripe",
    title: "Stripe",
    description:
      "Accept payments and grow your business. Stripe's official MCP server enables AI agents to manage customers, products, prices, payment links, invoices, subscriptions, and refunds, as well as search Stripe documentation.",
    provider: "Stripe",
    icon: "CreditCard",
    tint: "text-[#635bff]",
    capabilities: ["Skills", "MCP server", "OAuth", "Payments", "Billing"],
    mcpPreset: "stripe",
    version: "1.5.0",
    websiteUrl: "https://docs.stripe.com",
    repositoryUrl: "https://github.com/stripe/agent-toolkit",
    prompts: [
      "Create a Stripe Checkout subscription flow with monthly and annual tiers",
      "List recent failed invoices and webhook delivery errors in Stripe test mode",
      "Create a reusable Payment Link for our Pro Plan and verify webhook handling",
    ],
    commands: [
      { command: "/stripe", description: "Manage Stripe customers, products, prices, invoices, subscriptions, refunds, and docs via MCP.", tokens: 218 },
      { command: "/stripe-billing", description: "Design Stripe Billing subscriptions, metered usage, webhooks, and customer portal flows.", tokens: 186 },
    ],
    mcpServers: [
      mcpSpec("stripe", "https://mcp.stripe.com", [
        ["list_customers", "Search Stripe customers and payment methods.", 160],
        ["create_payment_link", "Generate a hosted Stripe Payment Link for a price.", 175],
        ["list_invoices", "Inspect paid, open, and past-due Stripe invoices.", 165],
        ["search_documentation", "Search official Stripe API documentation.", 160],
      ]),
    ],
  },
  {
    name: "wispr-flow",
    slug: "wispr-flow",
    title: "Wispr Flow",
    description:
      "Search and read your Wispr Flow meeting notes, transcripts, scratchpad notes, and calendar events. Read-only access to your own account.",
    provider: "Wispr",
    icon: "Mic",
    tint: "text-foreground",
    capabilities: ["Skills", "MCP server", "Notes", "Transcripts", "Read-only"],
    version: "1.0.3",
    websiteUrl: "https://wisprflow.ai",
    prompts: [
      "Find my Wispr Flow scratchpad notes from this morning and turn them into a spec",
      "Search Wispr Flow transcripts for customer feedback about onboarding",
      "Summarize today's calendar meetings and voice notes from Wispr Flow",
    ],
    commands: [
      { command: "/wispr-flow", description: "Search and read Wispr Flow voice notes, scratchpads, meeting transcripts, and calendar events.", tokens: 176 },
    ],
    mcpServers: [
      mcpSpec("wispr-flow", "https://mcp.wisprflow.ai/mcp", [
        ["search_notes", "Search Wispr Flow scratchpad and meeting notes.", 155],
        ["get_transcript", "Read a full voice transcript from Wispr Flow.", 160],
      ]),
    ],
  },
  {
    name: "zapier",
    slug: "zapier",
    title: "Zapier",
    description:
      "Automate workflows across 10,000+ apps. Run one-off actions or build automations for YouTube, Instagram, Gmail, Facebook Pages, LinkedIn, Slack, Pinterest.",
    provider: "Zapier",
    icon: "Zap",
    tint: "text-[#ff4f00]",
    capabilities: ["Skills", "MCP server", "Automation", "Workflows"],
    version: "1.3.0",
    websiteUrl: "https://zapier.com/mcp",
    prompts: [
      "List my configured Zapier MCP actions and run a Slack + HubSpot sync",
      "Draft a multi-step Zapier workflow that logs new leads to Sheets and notifies Slack",
      "Post an approved launch announcement across our connected LinkedIn and Slack actions",
    ],
    commands: [
      { command: "/zapier", description: "Trigger Zapier actions and design multi-app automations across 10,000+ integrations.", tokens: 196 },
    ],
    mcpServers: [
      mcpSpec("zapier", "https://mcp.zapier.com/mcp", [
        ["list_actions", "List enabled Zapier MCP actions across connected apps.", 160],
        ["execute_action", "Execute an approved Zapier action with structured parameters.", 185],
      ]),
    ],
  },
  {
    name: "zoho-books",
    slug: "zohobooks-antigravity",
    title: "Zoho Books",
    description:
      "Run Zoho Books: invoicing, bills, banking, journals, projects, items, taxes, customization and automation.",
    provider: "Zoho",
    icon: "Scale",
    tint: "text-[#2563eb]",
    capabilities: ["Skills", "MCP server", "Accounting", "Invoicing"],
    version: "1.1.0",
    websiteUrl: "https://www.zoho.com/books/",
    prompts: [
      "List overdue invoices in Zoho Books and draft polite payment reminders",
      "Summarize this month's bills, expenses, and cash flow from Zoho Books",
      "Create a draft invoice in Zoho Books for our completed consulting milestone",
    ],
    commands: [
      { command: "/zoho-books", description: "Manage Zoho Books invoices, bills, banking, journals, taxes, and accounting reports.", tokens: 198 },
    ],
    mcpServers: [
      mcpSpec("zoho-books", "https://mcp.zohobooks.com/mcp", [
        ["list_invoices", "List draft, sent, and overdue invoices in Zoho Books.", 165],
        ["create_invoice", "Create a draft customer invoice with line items and tax.", 180],
        ["list_expenses", "Query categorized bills and banking transactions.", 160],
      ]),
    ],
  },
  {
    name: "zoho-crm",
    slug: "zoho-crm-plugin",
    title: "Zoho CRM",
    description:
      "Build on Zoho CRM v8: REST API, Deluge functions, ClientScript, widgets, COQL and connections, with live CRM data through your Zoho MCP server.",
    provider: "Zoho",
    icon: "CircleUser",
    tint: "text-[#0ea5e9]",
    capabilities: ["Skills", "MCP server", "CRM", "Deluge", "COQL"],
    version: "1.2.0",
    websiteUrl: "https://www.zoho.com/crm/developer/",
    prompts: [
      "Write a Zoho CRM v8 COQL query to fetch Enterprise deals closing this quarter",
      "Create a Deluge workflow function and ClientScript validation for Leads",
      "Inspect live Accounts and Deals records via the Zoho CRM MCP server",
    ],
    commands: [
      { command: "/zoho-crm", description: "Build Zoho CRM v8 integrations (REST, COQL, Deluge, ClientScript) and query live CRM records.", tokens: 208 },
    ],
    mcpServers: [
      mcpSpec("zoho-crm", "https://mcp.zohocrm.com/mcp", [
        ["coql_query", "Run Zoho CRM Object Query Language queries.", 175],
        ["search_records", "Search Leads, Contacts, Accounts, and Deals.", 165],
        ["upsert_record", "Create or update CRM records with validation.", 170],
      ]),
    ],
  },
  {
    name: "zoho-desk",
    slug: "zoho-desk-antigravity",
    title: "Zoho Desk",
    description:
      "Zoho Desk plugin. Review, prioritize, and update Zoho Desk tickets directly through Zoho Desk MCP and includes a Ticket Prioritization Agent for triage and priority updates.",
    provider: "Zoho",
    icon: "MessageCircle",
    tint: "text-[#22c55e]",
    capabilities: ["Skills", "MCP server", "Agents", "Support"],
    version: "1.1.2",
    websiteUrl: "https://www.zoho.com/desk/",
    prompts: [
      "Triage all unassigned high-urgency Zoho Desk tickets from the last 24 hours",
      "Run the Ticket Prioritization Agent on our open support queue",
      "Draft an empathetic technical reply for ticket #4821 based on our docs",
    ],
    commands: [
      { command: "/zoho-desk", description: "Review, triage, prioritize, and update Zoho Desk support tickets via MCP.", tokens: 194 },
    ],
    agents: [
      {
        name: "ticket-prioritization-agent",
        description: "Triages incoming Zoho Desk tickets by SLA urgency, customer tier, and root cause to recommend priority updates.",
        tokens: 240,
      },
    ],
    mcpServers: [
      mcpSpec("zoho-desk", "https://mcp.zohodesk.com/mcp", [
        ["list_tickets", "List open, unassigned, or SLA-at-risk support tickets.", 165],
        ["update_ticket", "Update ticket priority, assignee, tags, or draft replies.", 170],
      ]),
    ],
  },
  {
    name: "zoho-projects",
    slug: "zoho-projects",
    title: "Zoho Projects",
    description:
      "Connect Zoho Projects to turn tasks and issues into working code. Access project context, investigate bugs, and update work items as you develop.",
    provider: "Zoho",
    icon: "CheckSquare",
    tint: "text-[#ef4444]",
    capabilities: ["Skills", "MCP server", "Project Management", "Issues"],
    version: "1.1.0",
    websiteUrl: "https://www.zoho.com/projects/",
    prompts: [
      "Pull open bug issues assigned to me in Zoho Projects for this milestone",
      "Update Zoho Projects task status and post a PR link after fixing the issue",
      "Summarize overdue tasks and milestone health across our active Zoho project",
    ],
    commands: [
      { command: "/zoho-projects", description: "Inspect Zoho Projects milestones, tasks, and bugs and update work items as you code.", tokens: 192 },
    ],
    mcpServers: [
      mcpSpec("zoho-projects", "https://mcp.zohoprojects.com/mcp", [
        ["list_projects", "List active Zoho Projects portals and milestones.", 155],
        ["list_tasks", "Query tasks and bug issues by assignee, status, or sprint.", 165],
        ["update_task", "Update task completion percentage, status, or comments.", 160],
      ]),
    ],
  },
];

// ─── Shelf 9: More Plugins (22 plugins: 6 preview + 16 more) ───

const MORE_PLUGINS_SPECS: readonly PluginSpecInput[] = [
  {
    name: "cad-and-simulation",
    slug: "cad",
    title: "CAD and Simulation",
    description:
      "3D mechanical & electrical CAD, PCB layout, FEA, CFD, thermal, and circuit simulation with an interactive 3D STEP/STL/GLB viewer. Build parametric parts and assemblies, run real physics solvers, and automate DFM checks.",
    provider: "Official",
    icon: "Boxes",
    tint: "text-[#38bdf8]",
    capabilities: ["Skills", "MCP server", "UI Plugins", "CAD", "FEA", "PCB"],
    version: "1.1.0",
    websiteUrl: "https://antigravity.google",
    prompts: [
      "Build a parametric aluminum mounting bracket in CadQuery and export STEP and STL",
      "Run a static FEA stress check on this bracket under a 250N cantilever load",
      "Design a 2-layer USB-C power breakout PCB and run DRC and DFM checks",
    ],
    commands: [
      { command: "/cad-parametric", description: "Author parametric 3D mechanical parts and assemblies in CadQuery / build123d and export STEP/STL/GLB.", tokens: 214 },
      { command: "/fea-simulation", description: "Run structural FEA, modal, thermal, and CFD physics simulations on 3D CAD geometry.", tokens: 208 },
      { command: "/pcb-design", description: "Create schematics, KiCad PCB layouts, SPICE circuit simulations, and DFM/DRC checks.", tokens: 198 },
      { command: "/cad-viewer", description: "Open STEP, STL, or GLB assemblies in the interactive 3D CAD Viewer side pane.", tokens: 164 },
    ],
    uiPlugins: [
      {
        name: "3D CAD Viewer",
        description: "Interactive WebGL side-pane viewer for STEP, STL, and GLB assemblies with cross-sections and measurements.",
      },
    ],
    mcpServers: [
      mcpSpec("cad_viewer_mcp", "local://sidecars/cad_viewer", [
        ["load_model", "Load a STEP, STL, or GLB model into the 3D CAD Viewer pane.", 165],
        ["measure_bounds", "Inspect bounding dimensions, volume, and surface area.", 150],
      ], { authBadge: "NONE", noSignInNeeded: true }),
    ],
  },
  {
    name: "looker",
    slug: "looker",
    title: "Looker",
    description:
      "Connect to your managed Looker MCP server to explore data, run saved Looks, build dashboards, and validate LookML.",
    provider: "Google",
    icon: "LineChart",
    tint: "text-[#4285f4]",
    capabilities: ["Skills", "MCP server", "BI", "LookML", "Analytics"],
    version: "1.2.0",
    websiteUrl: "https://cloud.google.com/looker/docs",
    prompts: [
      "Run our saved Weekly Revenue Look in Looker and break down growth by region",
      "Explore LookML models and dimensions to answer a retention cohort question",
      "Validate LookML changes and check for broken dashboard tiles before merging",
    ],
    commands: [
      { command: "/looker", description: "Explore Looker data, run saved Looks, build dashboards, and validate LookML via MCP.", tokens: 206 },
    ],
    mcpServers: [
      mcpSpec("looker", "https://mcp.looker.com/mcp", [
        ["run_look", "Execute a saved Look and return structured query results.", 175],
        ["run_inline_query", "Query a LookML Explore with dimensions, measures, and filters.", 190],
        ["get_lookml_model", "Inspect LookML models, explores, views, and field definitions.", 170],
      ]),
    ],
  },
  {
    name: "harvey",
    slug: "harvey",
    title: "Harvey",
    description:
      "Connect Harvey's legal AI for general legal Q&A, Vault project document analysis, and specialized knowledge source research.",
    provider: "Harvey",
    icon: "Scale",
    tint: "text-foreground",
    capabilities: ["Skills", "MCP server", "Legal AI", "Vault"],
    version: "1.1.0",
    websiteUrl: "https://www.harvey.ai",
    prompts: [
      "Analyze indemnification and limitation-of-liability clauses across our Vault contracts",
      "Run a legal Q&A research memo with citations from Harvey knowledge sources",
      "Compare redlines across three vendor MSA drafts in our Harvey Vault project",
    ],
    commands: [
      { command: "/harvey", description: "Run Harvey legal Q&A, Vault document review, and cited legal research via MCP.", tokens: 202 },
    ],
    mcpServers: [
      mcpSpec("harvey", "https://mcp.harvey.ai/mcp", [
        ["ask_harvey", "Run legal research and Q&A grounded in authorized knowledge sources.", 185],
        ["query_vault", "Analyze and extract structured findings from Vault project documents.", 190],
      ]),
    ],
  },
  {
    name: "n8n",
    slug: "n8n-skills",
    title: "n8n",
    description:
      "Build, test, and manage n8n workflows and Agents through your instance MCP server. Use official skills for node setup, credentials, and debugging.",
    provider: "n8n",
    icon: "Workflow",
    tint: "text-[#ea4b71]",
    capabilities: ["Skills", "MCP server", "Workflows", "Automation"],
    version: "1.2.4",
    websiteUrl: "https://docs.n8n.io",
    prompts: [
      "Build an n8n workflow that triages webhook alerts with an AI Agent node and posts to Slack",
      "Debug the failed JSON expression in execution #982 on my n8n instance",
      "Inspect existing n8n node credentials and export a clean workflow JSON template",
    ],
    commands: [
      { command: "/n8n", description: "Design, test, debug, and manage n8n workflows, nodes, and AI agents via instance MCP.", tokens: 208 },
      { command: "/n8n-expressions", description: "Write and debug n8n expressions, Code nodes, and webhook payload transformations.", tokens: 174 },
    ],
    mcpServers: [
      mcpSpec("n8n", "https://your-instance.app.n8n.cloud/mcp", [
        ["list_workflows", "List workflows and active trigger states on your n8n instance.", 165],
        ["create_workflow", "Create or update an n8n workflow JSON definition.", 190],
        ["get_execution", "Inspect execution logs, node outputs, and error stacks.", 175],
      ], { authBadge: "BEARER" }),
    ],
  },
  {
    name: "adspirer-marketing-analytics",
    slug: "adspirer-analytics",
    title: "Adspirer Marketing Analytics",
    description:
      "Read-only marketing analytics: report spend, conversions, CPA and ROAS across ad platforms, GA4 and Search Console. It never changes your accounts.",
    provider: "Adspirer",
    icon: "BarChart3",
    tint: "text-foreground",
    capabilities: ["Skills", "MCP server", "Marketing", "GA4", "Read-only"],
    version: "1.0.5",
    websiteUrl: "https://adspirer.com",
    prompts: [
      "Report ad spend, conversions, CPA, and ROAS across Google Ads and Meta for last 30 days",
      "Compare GA4 landing page conversion rates with Google Search Console clicks",
      "Spot campaigns with rising CPA this week and summarize pacing",
    ],
    commands: [
      { command: "/adspirer", description: "Read-only reporting on ad spend, CPA, ROAS, GA4, and Search Console performance.", tokens: 184 },
    ],
    mcpServers: [
      mcpSpec("adspirer", "https://mcp.adspirer.com/mcp", [
        ["report_ad_performance", "Query read-only spend, impressions, CPA, and ROAS across ad channels.", 175],
        ["query_ga4_gsc", "Pull GA4 conversions and Search Console query metrics.", 170],
      ]),
    ],
  },
  {
    name: "aiven",
    slug: "aiven",
    title: "Aiven",
    description:
      "Easily deploy managed PostgreSQL (pg), Kafka, OpenSearch, Clickhouse and other databases, streaming and apps. Free tier available, up and running in minutes.",
    provider: "Aiven",
    icon: "Database",
    tint: "text-[#ff3554]",
    capabilities: ["Skills", "MCP server", "PostgreSQL", "Kafka", "ClickHouse"],
    version: "1.1.0",
    websiteUrl: "https://aiven.io/docs",
    prompts: [
      "List my managed Aiven PostgreSQL and Kafka services and check cluster health",
      "Provision a free-tier Aiven PostgreSQL service and generate connection config",
      "Inspect Kafka topics and consumer lag on our Aiven streaming cluster",
    ],
    commands: [
      { command: "/aiven", description: "Deploy and inspect managed Aiven PostgreSQL, Kafka, OpenSearch, and ClickHouse services.", tokens: 196 },
    ],
    mcpServers: [
      mcpSpec("aiven", "https://mcp.aiven.io/mcp", [
        ["list_services", "List managed Aiven projects and database/streaming services.", 165],
        ["get_service_details", "Inspect cluster status, connection URIs, and service metrics.", 170],
      ], { authBadge: "BEARER" }),
    ],
  },
  {
    name: "bird",
    slug: "bird",
    title: "Bird",
    description:
      "Bird is the communications infrastructure AI agents operate: email, SMS, and WhatsApp Business, with a delivery timestamp or the exact failure reason.",
    provider: "Bird",
    icon: "Send",
    tint: "text-foreground",
    capabilities: ["Skills", "MCP server", "Email", "SMS", "WhatsApp"],
    version: "1.0.6",
    websiteUrl: "https://docs.bird.com",
    prompts: [
      "Check delivery status and failure reasons for our transactional SMS batch",
      "Send a confirmed WhatsApp Business template notification via Bird",
      "Audit recent email bounce codes and domain deliverability metrics in Bird",
    ],
    commands: [
      { command: "/bird", description: "Operate Bird Email, SMS, and WhatsApp Business messaging with verified delivery receipts.", tokens: 188 },
    ],
    mcpServers: [
      mcpSpec("bird", "https://mcp.bird.com/mcp", [
        ["send_message", "Send an approved email, SMS, or WhatsApp Business message.", 175],
        ["get_delivery_status", "Retrieve exact delivery timestamps or carrier failure reasons.", 160],
      ], { authBadge: "BEARER" }),
    ],
  },
  {
    name: "boardwise",
    slug: "boardwise",
    title: "BoardWise",
    description:
      "General guidance for licensed professionals facing licensing-board complaints, investigations, CE audits, deadlines and next steps. Not legal advice.",
    provider: "BoardWise",
    icon: "ClipboardList",
    tint: "text-foreground",
    capabilities: ["Skills", "Compliance", "Guidance"],
    version: "1.0.2",
    websiteUrl: "https://boardwise.app",
    prompts: [
      "Outline the standard response timeline and documentation checklist for a state CE audit",
      "Help organize a chronological factual summary for a licensing-board inquiry",
      "List key questions to prepare before meeting with a licensing defense attorney",
    ],
    commands: [
      { command: "/boardwise", description: "Structured general guidance for licensing-board inquiries, CE audits, and deadline tracking.", tokens: 174 },
    ],
  },
  {
    name: "cobrief",
    slug: "cobrief",
    title: "cobrief",
    description: "Search European procurement data and manage your tender pipeline.",
    provider: "cobrief",
    icon: "Search",
    tint: "text-[#9ca3af]",
    capabilities: ["Skills", "MCP server", "Procurement", "Tenders"],
    version: "1.0.3",
    websiteUrl: "https://cobrief.app",
    prompts: [
      "Search open European cloud infrastructure tenders matching CPV code 72000000",
      "Summarize qualification requirements and submission deadlines for saved tenders",
      "Review our active tender pipeline in cobrief and highlight upcoming deadlines",
    ],
    commands: [
      { command: "/cobrief", description: "Search European public procurement notices and manage your tender pipeline via cobrief MCP.", tokens: 176 },
    ],
    mcpServers: [
      mcpSpec("cobrief", "https://mcp.cobrief.app/mcp", [
        ["search_tenders", "Search European public procurement notices by CPV, country, and deadline.", 165],
        ["list_pipeline", "Review saved tenders and pipeline stages.", 150],
      ]),
    ],
  },
  {
    name: "cortex-appsec",
    slug: "cortex-appsec",
    title: "Cortex AppSec",
    description:
      "Real-time SAST guardrails, supply chain package risk enrichment, and secrets/SCA scanning of agent file edits, powered by Palo Alto Networks Cortex AppSec.",
    provider: "Palo Alto Networks",
    icon: "ShieldCheck",
    tint: "text-[#22c55e]",
    capabilities: ["Skills", "MCP server", "Rules", "SAST", "SCA", "Secrets"],
    version: "1.1.0",
    websiteUrl: "https://www.paloaltonetworks.com/cortex",
    prompts: [
      "Scan my recent code edits for SAST vulnerabilities and hardcoded secrets",
      "Check supply-chain risk scores before adding a new npm or PyPI dependency",
      "Remediate Cortex AppSec SCA findings across our lockfiles",
    ],
    commands: [
      { command: "/cortex-appsec", description: "Run real-time SAST, SCA, package risk enrichment, and secret scanning via Cortex AppSec.", tokens: 204 },
    ],
    rules: [
      {
        name: "cortex-appsec-guardrail",
        trigger: "always",
        description: "Validate newly added dependencies and edited files against Cortex AppSec SAST and secret policies.",
        tokens: 165,
      },
    ],
    mcpServers: [
      mcpSpec("cortex-appsec", "https://mcp.cortex.paloaltonetworks.com/mcp", [
        ["scan_code_sast", "Run SAST and secret detection on edited source files.", 180],
        ["check_package_risk", "Enrich npm/PyPI/Maven packages with supply-chain risk scores.", 170],
      ], { authBadge: "BEARER" }),
    ],
  },
  {
    name: "courtlistener",
    slug: "courtlistener",
    title: "CourtListener",
    description:
      "Search U.S. case law, federal dockets and filings, judges and oral arguments from CourtListener, and verify legal citations. Includes skills for legal research, citation checking, docket research and judge research.",
    provider: "Free Law Project",
    icon: "Scale",
    tint: "text-[#b91c1c]",
    capabilities: ["Skills", "MCP server", "Case Law", "Citations", "Dockets"],
    version: "1.2.0",
    websiteUrl: "https://www.courtlistener.com",
    prompts: [
      "Verify all U.S. case citations in this brief against CourtListener opinions",
      "Search Ninth Circuit opinions from the last 5 years on fair use in software",
      "Look up federal docket entries and recent filings for case 1:23-cv-08292",
    ],
    commands: [
      { command: "/courtlistener-research", description: "Search U.S. case law, opinions, and oral arguments on CourtListener.", tokens: 186 },
      { command: "/courtlistener-citations", description: "Verify legal citations and check quoted passages against official CourtListener opinions.", tokens: 178 },
      { command: "/courtlistener-dockets", description: "Inspect RECAP federal court dockets, filings, and judge backgrounds.", tokens: 174 },
    ],
    mcpServers: [
      mcpSpec("courtlistener", "https://www.courtlistener.com/mcp", [
        ["search_opinions", "Search U.S. federal and state judicial opinions.", 175],
        ["verify_citation", "Resolve and verify legal citations against CourtListener.", 165],
        ["search_dockets", "Search RECAP federal dockets and filings.", 165],
      ]),
    ],
  },
  {
    name: "courtroom5",
    slug: "courtroom5",
    title: "Courtroom5",
    description:
      "Civil legal guidance for people handling a U.S. court case without a lawyer: assess a case, find procedural deadlines, and get next steps.",
    provider: "Courtroom5",
    icon: "Scale",
    tint: "text-[#ef4444]",
    capabilities: ["Skills", "Civil Procedure", "Guidance"],
    version: "1.0.3",
    websiteUrl: "https://courtroom5.com",
    prompts: [
      "Explain the typical civil litigation stages and procedural deadlines after receiving a complaint",
      "Help organize claims, defenses, and supporting exhibits for a civil case outline",
      "Walk through standard discovery request categories in U.S. civil procedure",
    ],
    commands: [
      { command: "/courtroom5", description: "Civil procedure guidance, deadline checklists, and structured case organization for self-represented litigants.", tokens: 182 },
    ],
  },
  {
    name: "descrybe-legal-engine",
    slug: "descrybe-legal-engine",
    title: "Descrybe Legal Engine",
    description:
      "Research U.S. case law, statutes, regulations, and court rules. Find authorities, check quotations against opinions, and see how later courts cite a case.",
    provider: "Descrybe.ai",
    icon: "Scale",
    tint: "text-[#e11d48]",
    capabilities: ["Skills", "MCP server", "Case Law", "Statutes", "Citator"],
    version: "1.1.0",
    websiteUrl: "https://descrybe.ai",
    prompts: [
      "Find controlling U.S. appellate authorities on trade secret misappropriation and check subsequent treatment",
      "Verify verbatim quotations in this draft memo against the underlying court opinions",
      "Search relevant federal statutes and regulations governing data breach notification",
    ],
    commands: [
      { command: "/descrybe", description: "Search U.S. case law, statutes, regulations, verify quotations, and inspect citation treatment.", tokens: 194 },
    ],
    mcpServers: [
      mcpSpec("descrybe", "https://mcp.descrybe.ai/mcp", [
        ["search_authorities", "Search U.S. cases, statutes, regulations, and court rules.", 180],
        ["check_citator", "Check how subsequent courts cited or treated an opinion.", 170],
      ]),
    ],
  },
  {
    name: "directcase-legal-search",
    slug: "directcase-legal-search",
    title: "DirectCase Legal Search",
    description:
      "Legal research over national and EU law for lawyers: legislation, case law and regulatory decisions, every result linked to its source.",
    provider: "DirectCase",
    icon: "Scale",
    tint: "text-[#2563eb]",
    capabilities: ["Skills", "MCP server", "EU Law", "Case Law"],
    version: "1.0.4",
    websiteUrl: "https://directcase.eu",
    prompts: [
      "Search CJEU case law and EU directives on GDPR cross-border data transfers with primary source links",
      "Compare national regulatory decisions implementing the EU AI Act transparency obligations",
      "Retrieve primary EU legislation articles governing digital platform liability",
    ],
    commands: [
      { command: "/directcase", description: "Search EU and national legislation, case law, and regulatory decisions with primary links.", tokens: 186 },
    ],
    mcpServers: [
      mcpSpec("directcase", "https://mcp.directcase.eu/mcp", [
        ["search_eu_law", "Search EU directives, regulations, CJEU decisions, and national case law.", 180],
      ]),
    ],
  },
  {
    name: "firecrawl",
    slug: "firecrawl",
    title: "Firecrawl",
    description:
      "Search and access more data. Search the web, scrape any page into clean Markdown or structured data, and interact with live pages through hosted Firecrawl MCP.",
    provider: "Firecrawl",
    icon: "Flame",
    tint: "text-[#ff6b35]",
    capabilities: ["Skills", "MCP server", "Scraping", "Crawl", "Markdown"],
    mcpPreset: "firecrawl",
    version: "1.4.0",
    websiteUrl: "https://docs.firecrawl.dev",
    repositoryUrl: "https://github.com/mendableai/firecrawl-mcp-server",
    prompts: [
      "Scrape this API reference page into clean Markdown using Firecrawl",
      "Map all documentation URLs on a site and extract structured endpoint schemas",
      "Search the web with Firecrawl and extract pricing tiers into JSON",
    ],
    commands: [
      { command: "/firecrawl", description: "Scrape, crawl, map, and extract structured web data into Markdown or JSON via Firecrawl MCP.", tokens: 198 },
    ],
    mcpServers: [
      mcpSpec("firecrawl", "https://mcp.firecrawl.dev/mcp", [
        ["firecrawl_scrape", "Scrape a single URL into clean Markdown or structured JSON.", 170],
        ["firecrawl_crawl", "Crawl a website recursively with include/exclude patterns.", 180],
        ["firecrawl_map", "Discover all URLs across a domain rapidly.", 155],
        ["firecrawl_search", "Search the web and optionally scrape top results.", 170],
      ], { authBadge: "BEARER" }),
    ],
  },
  {
    name: "coreweave-forge-agent-lens",
    slug: "forge-agent-lens",
    title: "CoreWeave Forge Agent Lens",
    description:
      "Export agent, model, tool, and sub-agent spans through the CoreWeave Forge SDK.",
    provider: "CoreWeave",
    icon: "Activity",
    tint: "text-[#2563eb]",
    capabilities: ["Skills", "Telemetry", "Tracing", "SDK"],
    version: "1.0.2",
    websiteUrl: "https://www.coreweave.com",
    prompts: [
      "Configure CoreWeave Forge Agent Lens to export model and tool telemetry spans",
      "Inspect sub-agent latency breakdowns and token utilization exported via Forge SDK",
      "Add custom span attributes for evaluation runs in CoreWeave Forge",
    ],
    commands: [
      { command: "/forge-agent-lens", description: "Instrument and export agent, model, tool, and sub-agent telemetry spans via CoreWeave Forge SDK.", tokens: 184 },
    ],
  },
  {
    name: "ideals",
    slug: "ideals",
    title: "Ideals",
    description:
      "Work with your Ideals virtual data rooms: find and read documents, manage rooms, folders, users and permissions, and handle Q&A for due diligence.",
    provider: "Ideals",
    icon: "FolderOpen",
    tint: "text-[#10b981]",
    capabilities: ["Skills", "MCP server", "Data Rooms", "Due Diligence"],
    version: "1.0.5",
    websiteUrl: "https://www.idealsvdr.com",
    prompts: [
      "Search our Ideals due diligence data room for audited FY25 financial statements",
      "Review open Q&A threads in the Series C data room and draft responses",
      "Audit folder access permissions for external legal counsel groups in Ideals",
    ],
    commands: [
      { command: "/ideals", description: "Search Ideals virtual data rooms, manage folder permissions, and handle due diligence Q&A.", tokens: 192 },
    ],
    mcpServers: [
      mcpSpec("ideals", "https://mcp.idealsvdr.com/mcp", [
        ["search_vdr_documents", "Search documents and folders inside an Ideals virtual data room.", 170],
        ["list_qa_threads", "Inspect and answer due diligence Q&A items.", 165],
        ["manage_permissions", "Review room user groups and document access permissions.", 165],
      ]),
    ],
  },
  {
    name: "lawve",
    slug: "lawve",
    title: "Lawve",
    description:
      "Use legal methods and guidance shared by practitioners. Discover legal agent skills and apply their authors' methodologies.",
    provider: "Lawve",
    icon: "Scale",
    tint: "text-[#ef4444]",
    capabilities: ["Skills", "Legal", "Methodologies"],
    version: "1.0.3",
    websiteUrl: "https://lawve.ai",
    prompts: [
      "Find a practitioner-authored contract review checklist on Lawve for SaaS DPAs",
      "Apply Lawve's M&A diligence methodology to summarize key commercial risks",
      "Browse legal skill methodologies for IP assignment review",
    ],
    commands: [
      { command: "/lawve", description: "Discover and apply practitioner-authored legal methodologies and review frameworks.", tokens: 178 },
    ],
  },
  {
    name: "legal-data-hunter",
    slug: "legal-data-hunter",
    title: "Legal Data Hunter",
    description:
      "Search and resolve primary legal sources across 230+ jurisdictions: legislation, case law, and citations, via the Legal Data Hunter MCP.",
    provider: "Legal Data Hunter",
    icon: "Scale",
    tint: "text-[#0ea5e9]",
    capabilities: ["Skills", "MCP server", "Global Law", "Citations"],
    version: "1.0.4",
    websiteUrl: "https://legaldatahunter.com",
    prompts: [
      "Resolve primary statutory citations across UK, German, and Singaporean data privacy laws",
      "Search primary legislation and appellate case law across 230+ jurisdictions",
      "Verify cross-border regulatory citation references with official source links",
    ],
    commands: [
      { command: "/legal-data-hunter", description: "Search and resolve primary legislation, case law, and citations across 230+ jurisdictions.", tokens: 186 },
    ],
    mcpServers: [
      mcpSpec("legal-data-hunter", "https://mcp.legaldatahunter.com/mcp", [
        ["search_jurisdictions", "Search primary legal texts across 230+ global jurisdictions.", 175],
        ["resolve_citation", "Resolve statutory or case citations to official primary sources.", 160],
      ]),
    ],
  },
  {
    name: "legalquants",
    slug: "legalquants",
    title: "LegalQuants",
    description:
      "Search what LegalQuants members know about legal AI: community discussions, curated notes and your member profile. Sign in with your LegalQuants account.",
    provider: "LegalQuants",
    icon: "BookOpen",
    tint: "text-[#6366f1]",
    capabilities: ["Skills", "MCP server", "Legal AI", "Community"],
    version: "1.0.2",
    websiteUrl: "https://legalquants.com",
    prompts: [
      "Search LegalQuants community notes for legal AI evaluation benchmarks",
      "Summarize recent member discussions on automated contract redlining workflows",
      "Pull curated LegalQuants references on privilege-safe AI deployments",
    ],
    commands: [
      { command: "/legalquants", description: "Search LegalQuants legal AI community discussions and curated member notes.", tokens: 172 },
    ],
    mcpServers: [
      mcpSpec("legalquants", "https://mcp.legalquants.com/mcp", [
        ["search_discussions", "Search LegalQuants member discussions and curated notes.", 165],
      ]),
    ],
  },
  {
    name: "midpage-legal-research",
    slug: "midpage",
    title: "Midpage Legal Research",
    description:
      "Research US case law, statutes, and regulations, plus live dockets from federal and state courts. A Midpage account is required.",
    provider: "Midpage",
    icon: "Scale",
    tint: "text-[#2563eb]",
    capabilities: ["Skills", "MCP server", "US Case Law", "Dockets"],
    version: "1.0.5",
    websiteUrl: "https://www.midpage.ai",
    prompts: [
      "Research Delaware Chancery Court opinions on fiduciary duty in M&A transactions",
      "Pull live federal and state docket filings for a pending commercial dispute",
      "Cross-check statutory text and recent appellate interpretations via Midpage",
    ],
    commands: [
      { command: "/midpage", description: "Research U.S. case law, statutes, regulations, and live federal/state court dockets via Midpage MCP.", tokens: 192 },
    ],
    mcpServers: [
      mcpSpec("midpage", "https://mcp.midpage.ai/mcp", [
        ["search_us_caselaw", "Search federal and state case law, statutes, and regulations.", 180],
        ["get_live_docket", "Fetch live dockets and filings from federal and state courts.", 170],
      ]),
    ],
  },
  {
    name: "orca-security",
    slug: "orca-security",
    title: "Orca Security",
    description:
      "Investigate cloud risk from your IDE: query Orca alerts, assets, attack paths, CVEs and compliance posture, and triage findings with Orca's MCP server.",
    provider: "Orca Security",
    icon: "ShieldCheck",
    tint: "text-[#06b6d4]",
    capabilities: ["Skills", "MCP server", "Cloud Security", "Attack Paths"],
    version: "1.1.0",
    websiteUrl: "https://orca.security",
    prompts: [
      "List critical Orca cloud attack paths exposing internet-facing workloads",
      "Query Orca Security alerts and CVEs tied to our production Kubernetes cluster",
      "Review CIS and SOC 2 cloud compliance drift findings in Orca",
    ],
    commands: [
      { command: "/orca-security", description: "Investigate Orca cloud alerts, assets, attack paths, CVEs, and compliance posture via MCP.", tokens: 202 },
    ],
    mcpServers: [
      mcpSpec("orca-security", "https://mcp.orca.security/mcp", [
        ["list_alerts", "Query prioritized Orca cloud security alerts.", 175],
        ["get_attack_paths", "Inspect toxic combinations and internet-exposed attack paths.", 185],
        ["query_assets", "Inspect cloud assets, CVEs, and compliance posture.", 170],
      ]),
    ],
  },
];

export const REMAINING_MARKETPLACE_CATEGORIES: readonly CatalogCategory[] = [
  {
    id: "productivity",
    title: "Productivity & Project Management",
    subtitle: "Plan work, track issues, sign documents, and manage your notes and files.",
    preview: 6,
    items: PRODUCTIVITY_SPECS.map(toCatalogItem),
  },
  {
    id: "cloud-hosting",
    title: "Cloud Hosting & Deployment",
    subtitle: "Deploy and host your apps, sites, and their backends.",
    preview: 6,
    items: CLOUD_HOSTING_SPECS.map(toCatalogItem),
  },
  {
    id: "developer-tools",
    title: "Developer Tools",
    subtitle: "APIs, services, and tools to build, test, secure, and run your apps.",
    preview: 6,
    items: DEVELOPER_TOOLS_SPECS.map(toCatalogItem),
  },
  {
    id: "business",
    title: "Business",
    subtitle: "Payments, CRM, accounting, data, identity, customer support, marketing, and workflow automation.",
    preview: 6,
    items: BUSINESS_SPECS.map(toCatalogItem),
  },
  {
    id: "more-plugins",
    title: "More Plugins",
    subtitle: "Explore other marketplace customizations",
    preview: 6,
    items: MORE_PLUGINS_SPECS.map(toCatalogItem),
  },
];

const ALL_REMAINING_SPECS: readonly PluginSpecInput[] = [
  ...PRODUCTIVITY_SPECS,
  ...CLOUD_HOSTING_SPECS,
  ...DEVELOPER_TOOLS_SPECS,
  ...BUSINESS_SPECS,
  ...MORE_PLUGINS_SPECS,
];

export const REMAINING_PLUGIN_ENRICHMENTS: Readonly<Record<string, PluginEnrichment>> = Object.fromEntries(
  ALL_REMAINING_SPECS.map((spec) => [spec.name, toEnrichment(spec)]),
);
