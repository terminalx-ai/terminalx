import { secretStoreShort } from "@/lib/platform";
import type {
  PluginAgentSpec,
  PluginApiKeySpec,
  PluginCommand,
  PluginHookSpec,
  PluginMcpServerSpec,
  PluginOverviewDoc,
  PluginResourceLink,
  PluginRuleSpec,
  PluginSkillTableRow,
  PluginUiPluginSpec,
} from "@/lib/pluginCatalog";

export interface PluginEnrichment {
  version?: string;
  developer?: string;
  developerUrl?: string;
  websiteUrl?: string;
  repositoryUrl?: string;
  noPrompts?: boolean;
  noOverviewDoc?: boolean;
  prompts?: readonly string[];
  commands?: readonly PluginCommand[];
  agents?: readonly PluginAgentSpec[];
  rules?: readonly PluginRuleSpec[];
  uiPlugins?: readonly PluginUiPluginSpec[];
  hooks?: readonly PluginHookSpec[];
  apiKeys?: readonly PluginApiKeySpec[];
  mcpServers?: readonly PluginMcpServerSpec[];
  overviewDoc?: PluginOverviewDoc;
}

const SCIENCE_API_KEY_NCBI: PluginApiKeySpec = {
  providerId: "ncbi",
  label: "ncbi",
  summary: "Raises NCBI rate limits from 3 to 10 requests per second.",
  instructions: "Sign in to NCBI, open Account Settings, scroll to API Key Management and click Create an API Key.",
  getKeyUrl: "https://account.ncbi.nlm.nih.gov/settings/",
  domains: ["eutils.ncbi.nlm.nih.gov", "api.ncbi.nlm.nih.gov", "pmc.ncbi.nlm.nih.gov"],
  envVar: "NCBI_API_KEY",
};

const SCIENCE_API_KEY_OPENALEX: PluginApiKeySpec = {
  providerId: "openalex",
  label: "openalex",
  summary: "Gives OpenAlex requests their own daily budget instead of a shared one, and enables full-text PDF downloads.",
  instructions: "Create a free OpenAlex account and copy the API key from your account settings.",
  getKeyUrl: "https://openalex.org/settings/api",
  domains: ["api.openalex.org", "content.openalex.org"],
  envVar: "OPENALEX_API_KEY",
};

const SCIENCE_API_KEY_OPENFDA: PluginApiKeySpec = {
  providerId: "openfda",
  label: "openfda",
  summary: "Raises the openFDA daily limit from 1,000 to 120,000 requests.",
  instructions: "On the openFDA authentication page, click Get API Key and sign up with your email address.",
  getKeyUrl: "https://open.fda.gov/apis/authentication/",
  domains: ["api.fda.gov"],
  envVar: "OPENFDA_API_KEY",
};

/**
 * Rich documentation, MCP server tool breakdowns, prerequisites, developer attribution,
 * and external resource links for every Marketplace plugin — styled after the Gemini API
 * plugin reference design.
 */
export const PLUGIN_ENRICHMENT: Record<string, PluginEnrichment> = {
  // ── Featured ───────────────────────────────────────────────────────────────
  context7: {
    version: "1.0.14",
    developer: "Upstash",
    websiteUrl: "https://context7.com",
    repositoryUrl: "https://github.com/upstash/context7",
    mcpServers: [
      {
        name: "context7",
        url: "https://mcp.context7.com/mcp",
        domain: "mcp.context7.com",
        authBadge: "OAUTH",
        noSignInNeeded: true,
        tokens: 612,
        tools: [
          {
            name: "resolve-library-id",
            description: "Resolve a package or framework name into a versioned Context7-compatible library identifier.",
            tokens: 268,
          },
          {
            name: "get-library-docs",
            description: "Fetch up-to-date, version-specific documentation and code snippets for a resolved library.",
            tokens: 344,
          },
        ],
      },
    ],
    overviewDoc: {
      heading: "Context7",
      lead: "Pull up-to-date, version-specific library documentation and working code examples directly into your coding agent via [Context7](https://context7.com).",
      skillsTable: [
        {
          skill: "context7",
          description:
            "Resolve package names to versioned library IDs and inject current API references, migration guides, and code snippets directly into context.",
        },
      ],
      mcpServerSummary:
        "- `context7` (`https://mcp.context7.com/mcp`): Provides `resolve-library-id` and `get-library-docs` for live documentation lookup across thousands of libraries.",
      prerequisites: [
        "1. No sign-in required for standard documentation lookups.",
        "2. Optional: Add a Context7 API key in MCP settings for higher rate limits on private or high-volume repositories.",
      ].join("\n"),
      examplePrompts: [
        "\"Look up the latest React 19 `useActionState` docs with Context7.\"",
        "\"Fetch current Tailwind CSS v4 `@theme` configuration examples.\"",
        "\"Check the latest breaking changes in Vitest before upgrading.\"",
      ],
      resources: [
        { label: "Context7 Website", url: "https://context7.com", kind: "link" },
        { label: "GitHub Repository (upstash/context7)", url: "https://github.com/upstash/context7", kind: "github" },
      ],
    },
  },

  // ── Google Workspace ───────────────────────────────────────────────────────
  "google-docs": {
    version: "0.0.10",
    developer: "Google",
    websiteUrl: "https://developers.google.com/workspace/docs/api",
    mcpServers: [
      {
        name: "google-workspace",
        url: "stdio://terminalx/mcp-google",
        domain: "docs.googleapis.com",
        authBadge: "OAUTH",
        tokens: 480,
        tools: [
          { name: "gdocs_get", description: "Read plain text and structure from a Google Doc by URL or document ID.", tokens: 150 },
          { name: "gdocs_create", description: "Create a new Google Doc with a title and optional initial text.", tokens: 165 },
          { name: "gdocs_append", description: "Append text paragraphs to the end of an existing Google Doc.", tokens: 165 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Google Docs",
      lead: `Read, create, and edit your [Google Docs](https://docs.google.com) directly from TerminalX using OAuth tokens kept in ${secretStoreShort}.`,
      skillsTable: [
        {
          skill: "gdocs",
          description:
            "Summarize design docs from their `docs.google.com` link, draft proposals and launch announcements into new documents, and append structured updates.",
        },
      ],
      mcpServerSummary:
        "- `google-workspace` (`stdio://terminalx/mcp-google`): Provides `gdocs_get`, `gdocs_create`, and `gdocs_append` backed by OAuth tokens kept in " + secretStoreShort + ".",
      prerequisites: [
        "1. Connect a Google account in the **Accounts** tab (supports multiple accounts with custom labels such as `personal` or `work`).",
        "2. Credentials stay on this machine and are sent only to `docs.googleapis.com` and `www.googleapis.com`.",
      ].join("\n"),
      examplePrompts: [
        "\"Summarize this design doc and list the open questions.\"",
        "\"Draft a launch announcement in a new Google Doc from my release notes.\"",
        "\"Append an updated milestone timeline to the Q4 roadmap doc.\"",
      ],
      resources: [
        { label: "Google Docs API Reference", url: "https://developers.google.com/workspace/docs/api", kind: "link" },
      ],
    },
  },
  "google-sheets": {
    version: "0.0.10",
    developer: "Google",
    websiteUrl: "https://developers.google.com/workspace/sheets/api",
    mcpServers: [
      {
        name: "google-workspace",
        url: "stdio://terminalx/mcp-google",
        domain: "sheets.googleapis.com",
        authBadge: "OAUTH",
        tokens: 495,
        tools: [
          { name: "gsheets_read", description: "Read cell ranges in A1 notation from a Google Spreadsheet.", tokens: 160 },
          { name: "gsheets_write", description: "Write values or formulas into a cell range in a Google Spreadsheet.", tokens: 175 },
          { name: "gsheets_create", description: "Create a new Google Spreadsheet with a title.", tokens: 160 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Google Sheets",
      lead: "Inspect cell ranges, write formulas, and automate reporting across [Google Sheets](https://sheets.google.com) directly from your coding agent.",
      skillsTable: [
        {
          skill: "gsheets",
          description:
            "Read spreadsheet ranges, compute summaries, update tables with formulas, and create new tracking sheets from workspace data.",
        },
      ],
      mcpServerSummary:
        "- `google-workspace` (`stdio://terminalx/mcp-google`): Provides `gsheets_read`, `gsheets_write`, and `gsheets_create`.",
      prerequisites: [
        "1. Connect a Google account in the **Accounts** tab.",
        "2. Share or own the target `docs.google.com/spreadsheets` file with that account.",
      ].join("\n"),
      examplePrompts: [
        "\"Summarize Q4 revenue trends from this spreadsheet link.\"",
        "\"Write a summary table comparing planned vs actual spend in `Summary!A1:D10`.\"",
        "\"Create a new sprint velocity sheet and populate this week's metrics.\"",
      ],
      resources: [
        { label: "Google Sheets API Reference", url: "https://developers.google.com/workspace/sheets/api", kind: "link" },
      ],
    },
  },
  "google-slides": {
    version: "0.0.10",
    developer: "Google",
    websiteUrl: "https://developers.google.com/workspace/slides/api",
    mcpServers: [
      {
        name: "google-workspace",
        url: "stdio://terminalx/mcp-google",
        domain: "slides.googleapis.com",
        authBadge: "OAUTH",
        tokens: 340,
        tools: [
          { name: "gslides_get", description: "Extract slide titles and text content from a Google Slides presentation.", tokens: 170 },
          { name: "gslides_create", description: "Create a new Google Slides deck from a title.", tokens: 170 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Google Slides",
      lead: "Read slide decks, extract talking points, and spin up structured presentations in [Google Slides](https://slides.google.com).",
      skillsTable: [
        {
          skill: "gslides",
          description:
            "Extract slide copy and speaker takeaways from a deck URL, draft architecture review outlines, and create new presentations.",
        },
      ],
      mcpServerSummary:
        "- `google-workspace` (`stdio://terminalx/mcp-google`): Provides `gslides_get` and `gslides_create`.",
      prerequisites: [
        "1. Connect a Google account in the **Accounts** tab.",
      ].join("\n"),
      examplePrompts: [
        "\"Summarize the key takeaways and open questions from this slide deck.\"",
        "\"Create a 6-slide architecture review deck from my design notes.\"",
      ],
      resources: [
        { label: "Google Slides API Reference", url: "https://developers.google.com/workspace/slides/api", kind: "link" },
      ],
    },
  },
  "google-drive": {
    version: "0.0.10",
    developer: "Google",
    websiteUrl: "https://developers.google.com/workspace/drive/api",
    mcpServers: [
      {
        name: "google-workspace",
        url: "stdio://terminalx/mcp-google",
        domain: "www.googleapis.com",
        authBadge: "OAUTH",
        tokens: 345,
        tools: [
          { name: "gdrive_search", description: "Search files and folders in Google Drive by query or filename.", tokens: 180 },
          { name: "gdrive_get_file", description: "Inspect file metadata, MIME type, owners, and web view links.", tokens: 165 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Google Drive",
      lead: "Search, browse, and inspect files and folders across [Google Drive](https://drive.google.com) without leaving TerminalX.",
      skillsTable: [
        {
          skill: "gdrive",
          description:
            "Search Drive with query filters, inspect file metadata and owners, and locate docs, sheets, slides, or PDFs referenced in your project.",
        },
      ],
      mcpServerSummary:
        "- `google-workspace` (`stdio://terminalx/mcp-google`): Provides `gdrive_search` and `gdrive_get_file`.",
      prerequisites: [
        "1. Connect a Google account in the **Accounts** tab.",
      ].join("\n"),
      examplePrompts: [
        "\"Find the latest roadmap docs modified this week in Drive.\"",
        "\"Inspect metadata and owners for the Q3 launch folder.\"",
      ],
      resources: [
        { label: "Google Drive API Reference", url: "https://developers.google.com/workspace/drive/api", kind: "link" },
      ],
    },
  },
  "google-calendar": {
    version: "0.0.10",
    developer: "Google",
    websiteUrl: "https://developers.google.com/workspace/calendar/api",
    mcpServers: [
      {
        name: "google-workspace",
        url: "stdio://terminalx/mcp-google",
        domain: "www.googleapis.com",
        authBadge: "OAUTH",
        tokens: 365,
        tools: [
          { name: "gcalendar_list_events", description: "List upcoming Google Calendar events within a date range.", tokens: 175 },
          { name: "gcalendar_create_event", description: "Schedule a new Google Calendar event with time, description, and attendees.", tokens: 190 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Google Calendar",
      lead: "Check your schedule, find open time blocks, and create calendar events in [Google Calendar](https://calendar.google.com).",
      skillsTable: [
        {
          skill: "gcalendar",
          description:
            "Inspect upcoming meetings, check availability conflicts, and create focus blocks or team meetings with agendas and attendees.",
        },
      ],
      mcpServerSummary:
        "- `google-workspace` (`stdio://terminalx/mcp-google`): Provides `gcalendar_list_events` and `gcalendar_create_event`.",
      prerequisites: [
        "1. Connect a Google account in the **Accounts** tab.",
      ].join("\n"),
      examplePrompts: [
        "\"What meetings do I have tomorrow and what prep do they need?\"",
        "\"Schedule a 30-minute design review for Thursday at 3 PM.\"",
      ],
      resources: [
        { label: "Google Calendar API Reference", url: "https://developers.google.com/workspace/calendar/api", kind: "link" },
      ],
    },
  },
  gmail: {
    version: "0.0.10",
    developer: "Google",
    websiteUrl: "https://developers.google.com/workspace/gmail/api",
    mcpServers: [
      {
        name: "google-workspace",
        url: "stdio://terminalx/mcp-google",
        domain: "gmail.googleapis.com",
        authBadge: "OAUTH",
        tokens: 510,
        tools: [
          { name: "gmail_search", description: "Search Gmail threads and messages using standard Gmail query syntax.", tokens: 170 },
          { name: "gmail_get_message", description: "Read full headers and decoded body content of a Gmail message.", tokens: 170 },
          { name: "gmail_create_draft", description: "Create a ready-to-review draft email in Gmail without sending automatically.", tokens: 170 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Gmail",
      lead: "Search inbox threads, summarize long conversations, and draft replies directly in [Gmail](https://mail.google.com).",
      skillsTable: [
        {
          skill: "gmail",
          description:
            "Search threads with Gmail queries (`from:`, `has:attachment`, `is:unread`), extract action items, and compose drafts for your review.",
        },
      ],
      mcpServerSummary:
        "- `google-workspace` (`stdio://terminalx/mcp-google`): Provides `gmail_search`, `gmail_get_message`, and `gmail_create_draft`.",
      prerequisites: [
        "1. Connect a Google account in the **Accounts** tab.",
      ].join("\n"),
      examplePrompts: [
        "\"Summarize unread emails from the release thread today.\"",
        "\"Draft a concise follow-up email with the updated timeline.\"",
        "\"Find invoice attachments I received this month.\"",
      ],
      resources: [
        { label: "Gmail API Reference", url: "https://developers.google.com/workspace/gmail/api", kind: "link" },
      ],
    },
  },

  // ── Build with Google ──────────────────────────────────────────────────────
  "chrome-devtools": {
    version: "1.14.0",
    developer: "Chrome DevTools Team",
    repositoryUrl: "https://github.com/ChromeDevTools/chrome-devtools-mcp",
    noPrompts: true,
    noOverviewDoc: true,
    commands: [
      {
        command: "/a11y-debugging",
        description: "Uses Chrome DevTools MCP for accessibility (a11y) debugging and auditing based on web.dev guidelines.",
        tokens: 182,
      },
      {
        command: "/chrome-devtools",
        description: "Uses Chrome DevTools via MCP for efficient debugging, troubleshooting and browser automation.",
        tokens: 214,
      },
      {
        command: "/cookie-debugging",
        description: "Uses Chrome DevTools MCP for inspecting, debugging, and testing cookies, session state, authentication, and consent.",
        tokens: 174,
      },
      {
        command: "/debug-optimize-lcp",
        description: "Guides debugging and optimizing Largest Contentful Paint (LCP) using Chrome DevTools MCP tools.",
        tokens: 196,
      },
      {
        command: "/inspect-in-devtools",
        description: "Use this skill to connect to the Chrome DevTools UI for interactive debugging, UI/UX review, Q&A, and visual inspection.",
        tokens: 178,
      },
      {
        command: "/memory-leak-debugging",
        description: "Diagnoses and resolves memory leaks in JavaScript/Node.js applications.",
        tokens: 188,
      },
      {
        command: "/troubleshooting",
        description: "Uses Chrome DevTools MCP and documentation to troubleshoot connection and target issues.",
        tokens: 166,
      },
    ],
  },
  "android-cli": {
    version: "1.0.16625370",
    developer: "Android Developer Tools Team",
    prompts: [
      "Create a new Android project called MyFirstApp using the empty-activity template",
      "Run my app on a Samsung Galaxy Ultra device.",
      "Test my app and make sure that it's ready to publish to Google Play.",
    ],
    commands: [
      {
        command: "/android-cli",
        description: "Provides instructions for installing and using the `android` CLI. The `android` command-line tool is a critical tool for Android development.",
        tokens: 220,
      },
      {
        command: "/android-device-hub",
        description: "Instructions for working with the Android Device Hub sidecar, which lists, starts, stops, creates and removes AVDs and mirrors devices.",
        tokens: 186,
      },
      {
        command: "/compose-preview",
        description: "Instructions for the Android Compose Preview sidecar, which renders Jetpack Compose @Preview functions with `android preview`.",
        tokens: 178,
      },
    ],
    uiPlugins: [
      {
        name: "Android Compose Preview",
        description: "Renders Jetpack Compose previews with `android preview` and shows them in a pane.",
      },
      {
        name: "Android Device Hub",
        description: "Sidecar for managing Android Virtual Devices (list, start, stop, create, remove) via the android emulator and mirroring connected devices.",
      },
    ],
    overviewDoc: {
      heading: "Android CLI",
      heroLogo: true,
      lead: "**Android CLI** is the official command-line interface that standardizes core Android development competencies for agent-first workflows. It gives coding agents and developers an entry point to the official tools, skills, and documentation needed to build for Android efficiently.\n\nWhether you are scaffolding a new app, launching virtual devices, running fast incremental builds, inspecting live device layouts, or evaluating user journeys, the Android CLI streamlines development directly from your workspace.",
      sections: [
        {
          heading: "🚀 Key Capabilities",
          body: [
            "**🛠️ Project Scaffolding**",
            "- Initialize modern Android projects from official templates using `android create`.",
            "- Pre-configured with the latest Android Gradle Plugin (AGP), Jetpack Compose, and best practices.",
            "- Print environment information including SDK location, connected devices, and configuration variables using `android info` (use specific fields to narrow the output).",
            "",
            "**📱 Device & Emulator Management**",
            "- Inspect, create, and launch Android Virtual Devices (AVDs) directly from the terminal with `android emulator`.",
            "- Deploy and launch applications with fast delta installs using `android run`.",
            "",
            "**🧠 Agent Skills Management**",
            "- The `android skills` command provides an official way to discover, install, update, and manage recommended skills.",
            "- Skills installed using this command aren't removed if the Android plugin is uninstalled.",
            "",
            "**🔍 UI Layout Inspection & Screen Analysis**",
            "- Extract the live application layout tree in structured JSON using `android layout`.",
            "- Inspect UI hierarchies, interactive bounds, accessibility attributes, and focus states.",
            "- Capture device screenshots and resolve visual coordinates for automated interactions using `android screen`.",
            "",
            "**🧪 Journey Testing**",
            "- Test end-to-end user flows with Journey tests defined using natural language, using `android layout` and visual verification.",
            "- Output structured Markdown reports detailing pass/fail statuses, ADB interaction commands, and verification screenshots.",
            "",
            "**📚 Official Android Knowledge Base**",
            "- Search authoritative, up-to-date Android developer documentation directly from the CLI via `android docs search \"<query>\"`.",
            "- Fetch full articles and migration guides using `android docs fetch kb://...`.",
            "",
            "**🖥️ Device Hub & Compose Preview Panes**",
            "- **Android Device Hub**: list, start, stop, create, and remove Android Virtual Devices, and mirror and control emulators and physical devices connected to adb, in a side pane.",
            "- **Android Compose Preview**: render Jetpack Compose `@Preview` functions with `android preview` and review the results in a side pane.",
            "- Both panes are served by the Android CLI (`android sidecar run <name>`), which downloads their implementation on first use.",
          ].join("\n"),
        },
        {
          heading: "📦 Installation & Setup",
          body: [
            "If the `android` tool is not already in your `PATH`, install it using the platform-specific installer:",
            "",
            "**Linux**",
            "```bash",
            "curl -fsSL https://dl.google.com/android/cli/latest/linux_x86_64/install.sh | bash",
            "```",
            "",
            "**macOS (Apple Silicon)**",
            "```bash",
            "curl -fsSL https://dl.google.com/android/cli/latest/darwin_arm64/install.sh | bash",
            "```",
            "",
            "**macOS (Intel)**",
            "```bash",
            "curl -fsSL https://dl.google.com/android/cli/latest/darwin_x86_64/install.sh | bash",
            "```",
            "",
            "**Windows**",
            "```cmd",
            "curl -fsSL https://dl.google.com/android/cli/latest/windows_x86_64/install.cmd -o \"%TEMP%\\i.cmd\" && \"%TEMP%\\i.cmd\"",
            "```",
            "",
            "**Initialize Android CLI**",
            "You must run `android init` so your agent can discover and use Android CLI:",
            "```bash",
            "android init",
            "```",
            "",
            "**Update Android CLI**",
            "To keep your CLI and embedded skills up to date, run:",
            "```bash",
            "android update",
            "```",
          ].join("\n"),
        },
        {
          heading: "💡 Starter Prompts",
          body: [
            "Once enabled, try asking your agent:",
            "",
            "1. **Creating a new Android project:**",
            "   > *\"Create a new Android project called MyFirstApp using the empty-activity template\"*",
            "2. **Running on a device:**",
            "   > *\"Run my app on a Samsung Galaxy Ultra device.\"*",
            "3. **Testing & Play readiness:**",
            "   > *\"Test my app and make sure that it's ready to publish to Google Play.\"*",
          ].join("\n"),
        },
      ],
      commandRefTable: [
        { command: "android create", description: "Initialize a new Android project from available templates." },
        { command: "android describe", description: "Generate descriptive build target and artifact metadata for a project." },
        { command: "android run", description: "Build, deploy, and launch an application on a connected device or emulator." },
        { command: "android layout", description: "Returns the active UI layout tree in JSON format (supports `--pretty` and `--diff`)." },
        { command: "android screen", description: "Commands to view, capture, and target UI elements visually on device." },
        { command: "android emulator", description: "Create, start, stop, and list Android Virtual Devices (AVDs)." },
        { command: "android sdk", description: "Manage Android SDK packages, platforms, and build tools." },
        { command: "android docs", description: "Search and fetch documentation from the official Android Knowledge Base." },
        { command: "android info", description: "Print environment information including SDK location, connected devices, and configuration variables. Use specific fields to narrow the output." },
        { command: "android init", description: "Initialize the environment and install default Android CLI agent skills (skills that are installed aren't removed if the Android plugin is uninstalled)." },
        { command: "android skills", description: "Manage Android CLI skills (search, add, remove, list, update). Skills that are installed aren't removed if the Android plugin is uninstalled." },
        { command: "android update", description: "Update the Android CLI to the latest version." },
      ],
      footerNote: "For more documentation, visit [developer.android.com/tools/agents/android-cli](https://developer.android.com/tools/agents/android-cli).",
    },
  },
  firebase: {
    version: "1.0.3-agy.d2375b50",
    developer: "Firebase",
    developerUrl: "https://firebase.google.com",
    websiteUrl: "https://firebase.google.com/docs",
    repositoryUrl: "https://github.com/firebase/firebase-tools",
    noOverviewDoc: true,
    prompts: [
      "Set up Firebase in my app and connect it to a Firebase project",
      "Add Firebase Authentication with Google sign-in to my app",
      "Write and audit Firestore security rules for my data model",
    ],
    commands: [
      {
        command: "/extension-to-functions-codebase",
        description: "Skill for converting an installed Firebase Extension (or extension source) into a standalone Cloud Functions codebase.",
        tokens: 168,
      },
      {
        command: "/firebase-ai-logic-basics",
        description: "Official skill for integrating Firebase AI Logic (Gemini API) into web applications. Covers setup, multimodal, and structured output.",
        tokens: 184,
      },
      {
        command: "/firebase-app-hosting-basics",
        description: "Deploys and manages full-stack web applications (Next.js, Angular) with Server-Side Rendering on Firebase App Hosting.",
        tokens: 178,
      },
      {
        command: "/firebase-auth-basics",
        description: "Guide for setting up and using Firebase Authentication. Use this skill when the user's app requires user sign-in or sessions.",
        tokens: 176,
      },
      {
        command: "/firebase-basics",
        description: "Provides foundational Firebase CLI setup, CLI installation, version checks (`firebase-tools@latest --version`), and project initialization.",
        tokens: 172,
      },
      {
        command: "/firebase-crashlytics",
        description: "Comprehensive guide for Firebase Crashlytics, including provisioning and SDK usage.",
        tokens: 164,
      },
      {
        command: "/firebase-data-connect",
        description: "Builds and deploys Firebase SQL Connect (aka Firebase Data Connect) backends with PostgreSQL schemas.",
        tokens: 180,
      },
      {
        command: "/firebase-firestore",
        description: "Sets up, manages, queries, and configures Cloud Firestore databases (Standard/Enterprise edition).",
        tokens: 188,
      },
      {
        command: "/firebase-hosting-basics",
        description: "Deploys and configures classic Firebase Hosting for static websites and single-page apps (SPAs).",
        tokens: 166,
      },
      {
        command: "/firebase-remote-config-basics",
        description: "Manages Firebase Remote Config templates, feature flags, loading strategies, and SDKs.",
        tokens: 170,
      },
      {
        command: "/firebase-security-rules-auditor",
        description: "Audits Firebase (Firestore, Cloud Storage) security rules for vulnerabilities and privilege escalation.",
        tokens: 182,
      },
      {
        command: "/firestore-rules-creation",
        description: "Designs, authors, refactors, and hardens production-grade Cloud Firestore Security Rules (firestore.rules).",
        tokens: 186,
      },
      {
        command: "/xcode-project-setup",
        description: "Safely modifies Xcode projects (.pbxproj) to add Swift Packages and link Firebase files.",
        tokens: 160,
      },
    ],
    agents: [
      {
        name: "firestore-rules-author",
        description: "MANDATORY specialist subagent for Cloud Firestore Security Rules (firestore.rules). Use whenever creating, editing, or auditing Firestore rules.",
        tokens: 210,
      },
    ],
    rules: [
      {
        name: "remote-env-auth.md",
        description: "Guidance for authenticating the Firebase CLI and Google Cloud credentials safely in remote, container, or headless environments.",
        tokens: 132,
      },
    ],
  },
  "dart-flutter": {
    version: "1.0.7",
    developer: "Flutter Team",
    developerUrl: "https://flutter.dev",
    websiteUrl: "https://docs.flutter.dev",
    repositoryUrl: "https://github.com/flutter/flutter",
    prompts: [
      "Build a responsive Flutter layout that adapts across mobile, tablet, and desktop form factors",
      "Write a widget test using WidgetTester to verify UI rendering and user interactions",
      "Audit my app for accessibility",
    ],
    commands: [
      { command: "/dart-add-unit-test", description: "Write and organize unit tests for functions, methods, and classes using `package:test`.", tokens: 162 },
      { command: "/dart-build-cli-app", description: "Architectural patterns, entrypoint structure, exit codes, stream routing, and subprocess spawning for Dart CLI apps.", tokens: 168 },
      { command: "/dart-collect-coverage", description: "Collect coverage using the coverage package and create an LCOV report.", tokens: 148 },
      { command: "/dart-fix-runtime-errors", description: "Uses get_runtime_errors and lsp to fetch an active stack trace, locate the failing line, apply a fix, and verify.", tokens: 170 },
      { command: "/dart-generate-test-mocks", description: "Define and generate mock objects for external dependencies using `package:mockito` and `build_runner`.", tokens: 164 },
      { command: "/dart-migrate-to-checks-package", description: "Replace the usage of `expect` and similar functions from `package:matcher` to `package:checks`.", tokens: 156 },
      { command: "/dart-resolve-package-conflicts", description: "Workflow for fixing package version conflicts. Use this when `pub get` fails due to incompatible constraints.", tokens: 160 },
      { command: "/dart-run-static-analysis", description: "Execute `dart analyze` to identify warnings and errors, and use `dart fix --apply` to automatically remediate issues.", tokens: 158 },
      { command: "/dart-setup-ffi-assets", description: "Guides agents in compiling and packaging C/C++ source code into dynamic or static libraries (Code Assets).", tokens: 172 },
      { command: "/dart-use-doc-examples", description: "How to inject external code examples into Dartdoc using the `{@example}` directive.", tokens: 150 },
      { command: "/dart-use-ffigen", description: "Guide agents to use `package:ffigen` to automatically generate FFI bindings instead of writing them manually.", tokens: 164 },
      { command: "/dart-use-path-package", description: "Cross-platform file and directory path manipulation, segment splitting, extension extraction, and canonicalization.", tokens: 152 },
      { command: "/dart-use-pattern-matching", description: "Applies Dart 3 pattern matching, switch expressions, and destructuring idiomatically.", tokens: 158 },
      { command: "/dart-use-primary-constructors", description: "Help users write syntactically and semantically correct primary constructors in Dart.", tokens: 154 },
      { command: "/dart-write-documentation", description: "Rules and formatting guidelines for writing Dart `///` API documentation and doc comments.", tokens: 150 },
      { command: "/flutter-add-integration-test", description: "Configures Flutter Driver for app interaction and converts MCP actions into permanent integration tests.", tokens: 174 },
      { command: "/flutter-add-widget-preview", description: "Adds interactive widget previews to the project using the previews.dart system.", tokens: 156 },
      { command: "/flutter-add-widget-test", description: "Implement a component-level test using `WidgetTester` to verify UI rendering and user interactions.", tokens: 168 },
      { command: "/flutter-apply-architecture-best-practices", description: "Architects a Flutter application using the recommended layered approach (UI, Logic, Data).", tokens: 172 },
      { command: "/flutter-build-responsive-layout", description: "Use `LayoutBuilder`, `MediaQuery`, or `Expanded`/`Flexible` to create a layout that adapts to screen sizes.", tokens: 166 },
      { command: "/flutter-fix-layout-issues", description: "Fixes Flutter layout errors (overflows, unbounded constraints) using Dart and Flutter MCP tools.", tokens: 168 },
      { command: "/flutter-implement-json-serialization", description: "Create model classes with `fromJson` and `toJson` methods using `dart:convert`.", tokens: 162 },
      { command: "/flutter-setup-declarative-routing", description: "Configure `MaterialApp.router` using a package like `go_router` for advanced URL-based navigation.", tokens: 166 },
      { command: "/flutter-setup-localization", description: "Add `flutter_localizations` and `intl` dependencies, enable `generate: true` in `pubspec.yaml`, and configure ARB files.", tokens: 164 },
      { command: "/flutter-use-http-package", description: "Use the `http` package to execute GET, POST, PUT, or DELETE requests.", tokens: 154 },
    ],
    agents: [
      {
        name: "flutter_a11y_agent",
        description: "Audits Flutter code for accessibility (a11y). Invoke this agent when you need to review an application or pull request for semantics, focus order, and WCAG contrast.",
        tokens: 210,
      },
    ],
    rules: [
      {
        name: "flutter-hot-reload.md",
        description: "Trigger Flutter hot reload via `dart-mcp-server` after widget edits to verify live UI state and runtime errors cleanly.",
        tokens: 138,
      },
    ],
    mcpServers: [
      {
        name: "dart-mcp-server",
        url: "dart mcp-server",
        domain: "localhost",
        authBadge: "NONE",
        noSignInNeeded: true,
        tokens: 680,
        tools: [
          { name: "analyze_files", description: "Run the Dart static analyzer across the workspace.", tokens: 165 },
          { name: "hot_reload", description: "Trigger Flutter hot reload on the running app instance.", tokens: 160 },
          { name: "get_widget_tree", description: "Inspect the live Flutter widget tree and layout diagnostics.", tokens: 190 },
          { name: "run_tests", description: "Execute `dart test` or `flutter test` suites with structured results.", tokens: 165 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Flutter Agent Plugin",
      lead: "The official plugin for Dart and Flutter maintained by the Flutter team.\n\nThis plugin is designed to extend AI agent capabilities for Flutter development. It bundles together skills, MCP server configuration, and rules to provide tailored workflows and instructions to agents for common Dart and Flutter development workflows. By giving the agent domain expertise, you drastically reduce mistakes and ensure agents reliably complete tasks following best practices.",
      resources: [
        { label: "Dart skills", url: "https://github.com/dart-lang/ai", kind: "github" },
        { label: "Flutter skills", url: "https://github.com/flutter/flutter", kind: "github" },
      ],
    },
  },
  "google-cloud-developer": {
    version: "1.1.21-agy.d56e161c",
    developer: "Google LLC",
    developerUrl: "https://cloud.google.com",
    websiteUrl: "https://cloud.google.com/docs",
    repositoryUrl: "https://github.com/google/skills",
    prompts: [
      "Help me set up a new Google Cloud project, link billing, and configure local authentication.",
      "Configure Application Default Credentials (ADC) and IAM permissions for my local development environment.",
      "Search official Google Cloud documentation using Developer Knowledge and validate my gcloud CLI commands.",
    ],
    commands: [
      { command: "/finding-google-skills", description: "Google platform decision and setup guidance, loaded on demand from Google's skill catalog. Use when discovering and installing specialized Google Cloud skills.", tokens: 174 },
      { command: "/gcloud", description: "Provides safety-critical validation, guardrails, and data reduction for gcloud CLI operations across Google Cloud Platform.", tokens: 210 },
      { command: "/google-cloud-recipe-auth", description: "Provides expert guidance on Identity and Access Management (IAM) and authenticating and authorizing local and service identities.", tokens: 186 },
      { command: "/google-cloud-recipe-onboarding", description: "Guides a developer's first steps on Google Cloud, covering account creation, billing setup, and initial project configuration.", tokens: 182 },
      { command: "/retrieving-developer-knowledge", description: "Searches, retrieves, and synthesizes official Google developer documentation across Google Cloud and developer platforms.", tokens: 192 },
    ],
    rules: [
      {
        name: "google-cloud-discovery.md",
        description: "Always-on routing map that guides the agent to discover and suggest deeper product-specific skills (such as `gke-*`, `agent-platform-*`, `google-cloud-waf-*`, and `<product>-basics`).",
        tokens: 164,
      },
      {
        name: "remote-env-auth.md",
        description: "Authentication and credential safety rules for remote workspaces, non-interactive shells, and service account impersonation.",
        tokens: 148,
      },
    ],
    mcpServers: [
      {
        name: "developer-knowledge",
        url: "https://developerknowledge.googleapis.com/mcp",
        domain: "developerknowledge.googleapis.com",
        authBadge: "OAUTH",
        noSignInNeeded: true,
        tokens: 690,
        tools: [
          { name: "answer_query", description: "Ask natural-language technical questions grounded in official Google Cloud documentation.", tokens: 240 },
          { name: "search_documents", description: "Search official Google Cloud and developer documentation.", tokens: 225 },
          { name: "get_documents", description: "Fetch full Markdown content of official documentation pages.", tokens: 225 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Google Cloud Developer plugin",
      lead: "The `google-cloud-developer` plugin equips your coding agent with foundational skills, safety guardrails, and live documentation grounding for building on Google Cloud.\n\nThis plugin bundles curated Agent Skills, routing rules, and configuration for the **Developer Knowledge MCP server** into a single portable package.",
      sections: [
        {
          heading: "What's Included",
          body: [
            "**Bundled Skills**",
            "- `gcloud`: Safety-critical validation, best practices, and execution guardrails for `gcloud` CLI commands.",
            "- `google-cloud-recipe-auth`: Authentication workflows, credential selection, and service identity best practices.",
            "- `google-cloud-recipe-onboarding`: First-project onboarding, account setup, and billing configuration.",
            "- `finding-google-skills`: Discovery and on-demand installation of specialized skills from the Google Agent Skills repo.",
            "- `retrieving-developer-knowledge`: Grounded retrieval of official Google documentation.",
            "",
            "**MCP Server**",
            "- [Developer Knowledge MCP server](https://developers.google.com/knowledge): Provides AI agents with up-to-date grounding in official Google developer documentation over streamable HTTP.",
            "",
            "**Routing Rules**",
            "- `google-cloud-discovery.md`: Always-on routing map that guides the agent to discover and suggest deeper product-specific skills (such as `gke-*`, `agent-platform-*`, `google-cloud-waf-*`, and `<product>-basics`) when a task requires them.",
          ].join("\n"),
        },
        {
          heading: "Plugin in Action",
          body: [
            "To see how this plugin works, consider a situation where you're bootstrapping a new project as part of working on a script. With the `google-cloud-developer` plugin installed, you can prompt your agent:",
            "",
            "> *I'm brand new to this platform, and I need to get an account and a first project with billing set up. Then, I need my local machine authenticated so a script that I'm writing can call the APIs as a service identity instead of as me.*",
            "",
            "1. **Environment awareness:** The agent silently runs background checks against your live environment for prerequisites like CLI availability and potential existing projects or organizations.",
            "2. **Review:** The agent considers IAM best practices to avoid risks that might be assumed as part of the prompt, like accidental key leaks or git commits.",
            "3. **Interaction with guardrails:** The agent outlines a workflow roadmap and offers to act on those steps before modifying any resources.",
          ].join("\n"),
        },
        {
          heading: "Network, Sandbox, and Permission Requirements",
          variant: "note",
          body: "`gcloud`, `google-cloud-recipe-auth`, `google-cloud-recipe-onboarding` and the `developer-knowledge` MCP server only require `gcloud` and HTTPS access to `*.googleapis.com`, `docs.cloud.google.com`, and `developers.google.com`. Access to GitHub domains (`raw.githubusercontent.com`, `api.github.com`) and `curl` is only required at runtime for dynamic skill discovery (`finding-google-skills`) and the REST API fallback in `retrieving-developer-knowledge`. Dynamically fetched skills may require additional product-specific CLI tools or API endpoints.",
        },
        {
          heading: "1. Required Outbound URL Allowlist",
          body: [
            "| Domain / Endpoint | Used By | Purpose |",
            "| --- | --- | --- |",
            "| `https://raw.githubusercontent.com` (`githubusercontent.com`) | `finding-google-skills` | Fetches the `index.json` catalog and on-demand `SKILL.md` / reference files from `google/skills`. |",
            "| `https://github.com`, `https://api.github.com` | Installer, `finding-google-skills`, `google-cloud-discovery` | Installs the plugin and queries the GitHub Trees API fallback (`/repos/google/skills/git/trees/main`). |",
            "| `https://developerknowledge.googleapis.com` | `developer-knowledge` MCP, `retrieving-developer-knowledge` | Connects to the remote MCP server (`/mcp`) and REST API v1 fallback (`/v1/documents:*`, `/v1:answerQuery`). |",
            "| `https://*.googleapis.com` | `gcloud`, `google-cloud-recipe-auth`, `google-cloud-recipe-onboarding` | Authenticates and executes `gcloud` CLI commands against Google Cloud APIs. |",
            "| `https://docs.cloud.google.com`, `https://developers.google.com` | `gcloud`, `google-cloud-recipe-auth`, `google-cloud-recipe-onboarding` | Reads official Google Cloud documentation (`*.md.txt`). |",
          ].join("\n"),
        },
        {
          heading: "2. Required Terminal Command Permissions",
          body: [
            "- **Skill discovery & REST fallback** (`finding-google-skills`, `retrieving-developer-knowledge`): `curl` (`curl -sSL`, `curl -s -X POST`, `curl -s -G`), `jq`, `grep`, and optionally `npx skills` (only if installing discovered skills locally).",
            "- **Read-only `gcloud` checks** (`gcloud`, `google-cloud-recipe-onboarding`): `which gcloud`, `gcloud help`, `gcloud topic`, `gcloud cheat-sheet`, `gcloud auth list`, `gcloud config get-value`, `gcloud config list`, `gcloud organizations list`, `gcloud projects list`, `gcloud projects describe`, `gcloud billing projects describe`, `gcloud billing accounts list`, `gcloud compute regions list`, `gcloud compute zones list`.",
            "- **Interactive or state-changing `gcloud` commands** (`google-cloud-recipe-onboarding`, `google-cloud-recipe-auth`): `gcloud auth login`, `gcloud auth application-default login`, `gcloud config set`, `gcloud projects create`, `gcloud billing projects link`, `gcloud services enable`. Do not auto-allow these commands; keep them gated behind confirmation (Ask) or run them manually beforehand.",
          ].join("\n"),
        },
      ],
    },
  },
  "google-developer-knowledge": {
    version: "1.0.4",
    developer: "Google",
    websiteUrl: "https://developers.google.com/knowledge",
    prompts: [
      "Look up the exact gcloud CLI command and IAM roles needed to deploy a Cloud Run service with Secret Manager",
      "Search official Google documentation for how to implement structured outputs with the Gemini API",
      "Compare Cloud Run, GKE Autopilot, and App Engine based on official Google Cloud architecture guides",
    ],
    commands: [
      {
        command: "/retrieving-developer-knowledge",
        description:
          "Provides structured workflows and domain filter guidance so the agent selects the best query strategy, scopes searches to the right Google product domains, verifies version-sensitive API details, and falls back cleanly when needed.",
        tokens: 196,
      },
    ],
    mcpServers: [
      {
        name: "knowledge",
        url: "https://developerknowledge.googleapis.com/mcp",
        domain: "developerknowledge.googleapis.com",
        authBadge: "OAUTH",
        noSignInNeeded: true,
        tokens: 690,
        tools: [
          {
            name: "answer_query",
            description: "Ask natural-language technical questions and receive synthesized answers grounded in official Google documentation with source citations.",
            tokens: 240,
          },
          {
            name: "search_documents",
            description: "Search across official Google developer documentation for matching pages and snippets.",
            tokens: 225,
          },
          {
            name: "get_documents",
            description: "Fetch the full Markdown content of one or more documentation pages by document name (accepts up to 20 document names in a single call).",
            tokens: 225,
          },
        ],
      },
    ],
    overviewDoc: {
      heading: "Google Developer Knowledge",
      lead: "Equip your agent with direct access to Google's official developer documentation and knowledge base. Search documentation, retrieve full reference pages, and get grounded answers across Google's developer ecosystem.",
      sections: [
        {
          heading: "Overview",
          body: [
            "The **Google Developer Knowledge** plugin connects your coding agent to the official [Google Developer Knowledge API](https://developers.google.com/knowledge) and Model Context Protocol (MCP) server. Instead of relying on model training cutoffs or unverified web search results, your agent can directly query authoritative documentation across:",
            "",
            "- **Google Cloud & Apigee** (`cloud.google.com`, `docs.cloud.google.com`, `docs.apigee.com`)",
            "- **Google AI, Gemini & ML** (`ai.google.dev`, `adk.dev`, `genkit.dev`, `antigravity.google`, `geminicli.com`, `www.tensorflow.org`)",
            "- **Android** (`developer.android.com`)",
            "- **Firebase** (`firebase.google.com`)",
            "- **Flutter & Dart** (`docs.flutter.dev`, `dart.dev`)",
            "- **Chrome & Web** (`developer.chrome.com`, `web.dev`)",
            "- **Google Developers, Workspace & Home** (`developers.google.com`, `knowledge.workspace.google.com`, `developers.home.google.com`)",
            "- **Go, Google Maps Platform & Fuchsia** (`go.dev`, `mapsplatform.google.com`, `fuchsia.dev`)",
          ].join("\n"),
        },
        {
          heading: "Authentication & Setup",
          body: [
            "Using the Google Developer Knowledge API and MCP server requires a Google Cloud project with the **Developer Knowledge API** (`developerknowledge.googleapis.com`) enabled. You can authenticate using either **Application Default Credentials (ADC)** (ensure your account has the **Service Usage Consumer** `roles/serviceusage.serviceUsageConsumer` IAM role on `YOUR_PROJECT_ID`) or an API key.",
            "",
            "**Option 2: Developer Knowledge API Key**",
            "Alternatively, create an API key in the [Google Cloud Console Credentials page](https://console.cloud.google.com/apis/credentials) (restricted to the **Developer Knowledge API**) and export it in your environment for the skill's REST API fallback:",
            "```bash",
            "export DEVELOPER_KNOWLEDGE_API_KEY=\"your-api-key\"",
            "export DEVELOPERKNOWLEDGE_API_KEY=\"your-api-key\"",
            "```",
            "",
            "To authenticate the remote MCP server directly with an API key instead of ADC, configure the `X-Goog-Api-Key` header in your MCP server configuration:",
            "```json",
            "{",
            "  \"mcpServers\": {",
            "    \"knowledge\": {",
            "      \"serverUrl\": \"https://developerknowledge.googleapis.com/mcp\",",
            "      \"headers\": {",
            "        \"X-Goog-Api-Key\": \"YOUR_API_KEY\"",
            "      }",
            "    }",
            "  }",
            "}",
            "```",
          ].join("\n"),
        },
        {
          heading: "Included Components",
          body: [
            "**Remote MCP Server (`knowledge`)**",
            "Connects to `https://developerknowledge.googleapis.com/mcp` and provides tools for documentation retrieval:",
            "- `answer_query`: Ask natural-language technical questions and receive synthesized answers grounded in official Google documentation with source citations.",
            "- `search_documents`: Search across official Google developer documentation for matching pages and snippets.",
            "- `get_documents`: Fetch the full Markdown content of one or more documentation pages by document name (accepts up to 20 document names in a single call).",
            "",
            "**Agent Skill (`retrieving-developer-knowledge`)**",
            "Provides structured workflows and domain filter guidance so the agent selects the best query strategy, scopes searches to the right Google product domains, verifies version-sensitive API details, and falls back cleanly when needed.",
          ].join("\n"),
        },
      ],
    },
  },
  "google-maps-platform": {
    version: "1.0.0",
    developer: "Google Maps Platform",
    noPrompts: true,
    noOverviewDoc: true,
    commands: [
      {
        command: "/google-maps-platform",
        description: "A collection of skills for architecting and implementing production-ready code using Google Maps Platform APIs.",
        tokens: 212,
      },
    ],
  },
  robotics: {
    version: "0.1.14",
    developer: "Google",
    websiteUrl: "https://deepmind.google/models/gemini-robotics/",
    repositoryUrl: "https://github.com/google-deepmind/robotics-antigravity-plugin",
    prompts: [
      "Localize the target object in 3D from RGB-only cameras",
      "Plan a collision-free joint trajectory in MuJoCo",
      "Run closed-loop eye-in-hand visual servoing",
    ],
    rules: [
      {
        name: "mujoco-asset-standards",
        trigger: "model_decision",
        description:
          "Authoritative standards and best practices for constructing, normalizing, and validating MuJoCo 3D assets (MJCF XML and MjSpec), collision geometry, materials, affordance sites, and physical parameters.",
        tokens: 184,
      },
      {
        name: "mujoco-studio-workflow",
        trigger: "model_decision",
        description:
          "Workflow rules for authoring, modifying, controlling, debugging, and visualizing interactive MuJoCo simulations, scenes, and MuJoCo Studio UI panels.",
        tokens: 146,
      },
      {
        name: "physical-robot-safety",
        trigger: "model_decision",
        description:
          "Mandatory safety, joint speed limits, drop-proof homing/teardown, and motor heartbeat rules when controlling, calibrating, probing, or scripting physical robot arms, grippers, or motor buses.",
        tokens: 162,
      },
    ],
    commands: [
      {
        command: "/blender-creation",
        description:
          "Creates physically calibrated, articulated, PBR-textured 3D MuJoCo assets (MJCF model.xml, .mjz, mjSpec) from scratch using headless Blender, convex collision synthesis, 10-scenario auditing, and Studio preview.",
        tokens: 196,
      },
      {
        command: "/fr3-duo-control",
        description:
          "Brings up, homes, and controls a dual-arm Franka Research 3 (FR3 Duo) cell with Robotiq 2F-85 grippers, ZED Mini, and RealSense D405 cameras via pylibfranka on hardware or in MuJoCo sim.",
        tokens: 188,
      },
      {
        command: "/i2rt-yam-bringup",
        description:
          "Checks and installs the I2RT YAM SDK (i2rt), configures Linux socketcan or macOS gs_usb CAN bringup for I2RT YAM robot arms, and provides a wave smoke test.",
        tokens: 174,
      },
      {
        command: "/i2rt-yam-ik",
        description:
          "Solves 6-DOF inverse kinematics for the I2RT YAM and YAM Pro robot arm using Mink + DAQP on combined YAM + gripper MJCF.",
        tokens: 168,
      },
      {
        command: "/iteration",
        description:
          "Staged execution and video-based debugging workflow for physical or MuJoCo simulated robots: splitting tasks into stages, reviewing rollout videos, and verifying completion after settle.",
        tokens: 176,
      },
      {
        command: "/motion-planning",
        description:
          "Plans collision-free 6-DoF grasped-object paths, coupled robot arm+object joint trajectories, and Cartesian contact strokes for SO-101, I2RT YAM, ALOHA, or MuJoCo robots.",
        tokens: 186,
      },
      {
        command: "/mujoco-accelerated",
        description:
          "MuJoCo GPU and TPU batch simulation with MJX (mujoco.mjx in JAX) and MJWarp (mujoco_warp in Warp).",
        tokens: 178,
      },
      {
        command: "/mujoco-audit",
        description:
          "Audits, validates, and remediates MuJoCo 3D assets (MJCF model.xml, .mjz, or mjSpec) using the 7-point static/PBR/mesh hygiene checker and 10-scenario physical test suite.",
        tokens: 184,
      },
      {
        command: "/mujoco-gui",
        description:
          "Dear ImGui and ImPlot user interface design for MuJoCo Studio and MuJoCo viewer plugins (C++ ux/ components).",
        tokens: 168,
      },
      {
        command: "/mujoco-parity",
        description:
          "Cross-engine physics parity comparison between MuJoCo (CPU, float64) and accelerated backends (MJWarp, MJX).",
        tokens: 172,
      },
      {
        command: "/mujoco-playground",
        description:
          "Runs and zero-shot transfers robot controllers across MuJoCo Playground sim and physical SO-101 or I2RT YAM DeviceLayers via PlaygroundSim2Real and setup_scene.",
        tokens: 192,
      },
      {
        command: "/mujoco-playground-rl",
        description:
          "Authors, inspects in Studio, audits, trains, monitors in TensorBoard, and deploys GPU-accelerated locomotion, dexterous, and vision RL tasks on MuJoCo Playground and Menagerie robots.",
        tokens: 198,
      },
      {
        command: "/mujoco-python",
        description:
          "MuJoCo Python (`import mujoco`) simulation lifecycle (MjSpec, MjModel, MjData) and stepping (mj_step, mj_forward).",
        tokens: 180,
      },
      {
        command: "/mujoco-rendering",
        description:
          "MuJoCo offscreen image rendering using mujoco.Renderer in Python and the MuJoCo C/C++ rendering API.",
        tokens: 168,
      },
      {
        command: "/mujoco-showcase-shot",
        description:
          "Renders a studio-lit 360-degree turntable showcase video (.mp4) and keyframe sheet for a MuJoCo asset using MuJoCo's Filament PBR renderer.",
        tokens: 164,
      },
      {
        command: "/mujoco-spec-editing",
        description:
          "MuJoCo procedural model authoring, editing, and tuning with MjSpec (`mujoco.MjSpec` in Python and C++).",
        tokens: 176,
      },
      {
        command: "/mujoco-studio",
        description:
          "Builds and launches interactive MuJoCo Studio viewers and plugins in Python and C++, covering decoupled simulation loops.",
        tokens: 174,
      },
      {
        command: "/mujoco-studio-sidecar",
        description:
          "Runs the MuJoCo Studio Web sidecar (studiod daemon) to stream a live, hot-reloading 3D MuJoCo simulation and read captured SimHistory frames.",
        tokens: 172,
      },
      {
        command: "/pick-and-place",
        description:
          "Cross-embodiment robotic pick-and-place guide and gripper/wrist helpers for grasping, moving, rotating, stacking, binning, or placing objects in sim or on hardware.",
        tokens: 178,
      },
      {
        command: "/rgb-object-localization",
        description:
          "Localizes metric 3D object coordinates and principal orientation axes of manipulation targets from RGB-only workspace cameras using spatial reasoning, plane projection, or two-view stereo.",
        tokens: 188,
      },
      {
        command: "/share-example",
        description:
          "Packages a real-robot or simulation demo (compact transcript, final files, videos under 10 MB) into a scrubbed bundle for GitHub Discussions Show and Tell.",
        tokens: 152,
      },
      {
        command: "/sim2real-gauntlet",
        description:
          "Verifies a robot manipulation controller in MuJoCo simulation (robosim_gauntlet) across perturbation tiers T0–T4 with .mcap logging, physical safety grading, and paired Common Random Numbers.",
        tokens: 194,
      },
      {
        command: "/sim2real-iteration",
        description:
          "Guides disciplined MuJoCo robotics sim-to-real controller iteration using robosim_gauntlet verification, preflight scene/goal audits, deterministic episode forking, and adversarial critic reviews.",
        tokens: 186,
      },
      {
        command: "/so101-bringup",
        description:
          "Guides physical SO-101 6-DOF robot arm bring-up from LeRobot environment setup through STS3215 joint calibration, camera discovery, and Hello World wave smoke test.",
        tokens: 182,
      },
      {
        command: "/visual-servoing",
        description:
          "Aligns an eye-in-hand physical or simulated robot arm end-effector (SO-101, I2RT YAM, or MuJoCo grippers) and grasp orientation to sub-millimeter precision using robot IBVS.",
        tokens: 180,
      },
      {
        command: "/workspace-calibration",
        description:
          "Lazy cross-session robot workspace calibration (.robot_calibration.json) and tested helpers for surface-height probing, wrist hand-eye checks, local Jacobians, and camera staleness.",
        tokens: 176,
      },
    ],
    uiPlugins: [
      {
        name: "MuJoCo Studio",
        description: "Live, hot-reloading 3D MuJoCo simulation web sidecar streamed directly in a side pane.",
      },
    ],
    overviewDoc: {
      heading: "Robotics",
      lead: "**Advancing accessible robotics.** The Robotics plugin brings frontier spatial reasoning, multimodal perception, and code generation directly into the real-time robot loop. Your agent writes the controller, tests it in [MuJoCo](https://mujoco.org) simulation, and runs the same code on a real robot arm — or works in simulation only with no robot hardware.",
      sections: [
        {
          heading: "Examples",
          body: "**Cookie factory:** An I2RT YAM Pro arm sorts cookies from a moving conveyor belt into two boxes — running the same controller across MuJoCo simulation and real robot hardware.",
        },
        {
          heading: "Example prompts — Simulation only (no robot needed)",
          body: [
            "- *\"Generate a pelican riding a bicycle simulation in MuJoCo.\"*",
            "- *\"Create a MuJoCo grocery sorting task using a LeRobot SO-101 arm. Scatter groceries across a countertop and sort them into bins without crushing fragile items.\"*",
            "- *\"Build a realistic coffee shop scene in MuJoCo with bimanual Franka Research 3 robot arms, espresso machine, cups, and serving counter. All object movements must be driven by contact from the robot.\"*",
            "- *\"In simulation, build my setup from these photos: one YAM Pro arm, a moving conveyor belt, two types of cookies, and two boxes.\"*",
          ].join("\n"),
        },
        {
          heading: "Example prompts — Real robot",
          body: [
            "- *\"Bring up my real SO-101 arm and use it to pick up the blue marker from the table. Record a video.\"*",
            "- *\"Bring up my real YAM arm and use it to wave hi. Record a video.\"*",
            "- *\"Bring up my real YAM arm and use it to place the pen several inches deep inside the tall box without touching the walls.\"*",
          ].join("\n"),
        },
        {
          heading: "Safety on real robots",
          variant: "warning",
          body: "A moving robot can injure people and damage equipment. Stay next to the robot, keep the workspace clear, and keep a way to cut power within reach. You are responsible for the safe operation of your robot.",
        },
        {
          heading: "License",
          body: "Copyright 2026 Google LLC. Licensed under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0). Some skills download third-party software and robot models, or call third-party services such as the Gemini API, at run time.",
        },
      ],
      resources: [
        { label: "Gemini Robotics (deepmind.google/models/gemini-robotics)", url: "https://deepmind.google/models/gemini-robotics/", kind: "link" },
        { label: "GitHub Repository (google-deepmind/robotics-antigravity-plugin)", url: "https://github.com/google-deepmind/robotics-antigravity-plugin", kind: "github" },
        { label: "GitHub Discussions (Show and tell)", url: "https://github.com/google-deepmind/robotics-antigravity-plugin/discussions", kind: "github" },
      ],
    },
  },
  "google-antigravity-sdk": {
    version: "0.0.9",
    developer: "Google",
    noPrompts: true,
    noOverviewDoc: true,
    commands: [
      {
        command: "/google-antigravity-sdk",
        description: "Design, implement, and debug autonomous AI agents and multi-agent systems using the Google Antigravity Python SDK.",
        tokens: 214,
      },
    ],
  },
  "modern-web-guidance": {
    version: "1.0.4",
    developer: "Google Chrome",
    developerUrl: "https://developer.chrome.com",
    websiteUrl: "https://web.dev",
    repositoryUrl: "https://github.com/GoogleChrome/modern-web-guidance",
    prompts: [
      "Audit this component for Baseline Widely Available CSS and HTML APIs instead of JS polyfills",
      "Replace legacy scroll listeners with CSS scroll-driven animations and IntersectionObserver",
      "Build a Manifest V3 Chrome Extension following modern web best practices",
    ],
    commands: [
      {
        command: "/chrome-extensions",
        description: "Build and publish Chrome Extensions using Manifest V3 best practices.",
        tokens: 194,
      },
      {
        command: "/modern-web-guidance",
        description: "Search tool for modern web development best practices. MANDATORY: Execute FIRST for all HTML/CSS/JS web platform tasks.",
        tokens: 216,
      },
    ],
    overviewDoc: {
      heading: "Modern Web Guidance",
      lead: "Keep your coding agent up to date with the latest web best practices using an offline, zero-dependency semantic search CLI grounded in MDN Web Docs, W3C, WHATWG, and web.dev.",
      sections: [
        {
          heading: "Project Configuration (.mwgrc)",
          body: [
            "Configure Origin Trial and volatile feature opt-ins for a repository with an optional `.mwgrc` JSON file in your project root (or `~/.mwgrc` as a user-level fallback), which you can commit to share across your team:",
            "",
            "- `npx modern-web-guidance@latest set-allow-origin-trials` → `\"allowOriginTrials\": true`: Unlocks guides for experimental Origin Trial APIs.",
            "- `npx modern-web-guidance@latest set-allow-volatile-features` → `\"allowVolatileFeatures\": true`: Unlocks guides for volatile single-engine features.",
            "",
            "Set `\"telemetry\": false` in the project `.mwgrc` or `~/.mwgrc` to opt out of usage telemetry.",
          ].join("\n"),
        },
        {
          heading: "How It Works",
          body: [
            "1. **Activation:** The coding agent activates the `modern-web-guidance` skill for web platform tasks and uses the `modern-web-guidance` CLI.",
            "2. **Local Semantic Search:** Runs `modern-web-guidance search \"<query>\"` locally using an offline, zero-dependency embedding model and BM25 search engine (no search API calls or API keys).",
            "3. **Guide Fetch:** Retrieves targeted patterns, gotchas, and fallbacks via `modern-web-guidance retrieve <guide-id>`.",
          ].join("\n"),
        },
        {
          heading: "Offline Execution",
          variant: "tip",
          body: "We use `npx` to keep guides up to date, but the CLI itself works completely offline (once cached, via `npx --offline`) with a self-contained, zero-dependency npm package for low latency and supply-chain security.",
        },
        {
          heading: "Evals to prove this works well",
          body: [
            "We run automated evaluations using a closed-loop validation pipeline comparing coding agents in guided vs. unguided modes across 229 real web app tasks (+34pp to +43pp uplift):",
            "```text",
            "[ Expert-authored guidance and demo ]",
            "        |",
            "        v",
            "[ Target generation ] ---> Tasks on real webapps, Golden solutions, Playwright graders",
            "        |",
            "        v",
            "[ Calibration loop ] ----> Runs Grader on Golden Solutions (Must Pass 100%)",
            "        |                  Runs Grader on Unmodified Base App (Must Fail 100%)",
            "        v",
            "[ E2E agent evals ] -----> Runs coding agents in guided vs. unguided modes",
            "                           Compares pass rates and accessibility w/ and w/o the skill",
            "```",
          ].join("\n"),
        },
        {
          heading: "Telemetry & Privacy",
          variant: "tip",
          body: [
            "To opt out of anonymous usage telemetry, use any one of these options:",
            "```shell",
            "npx modern-web-guidance@latest install --telemetry=false",
            "```",
            "Or set `\"telemetry\": false` in `.mwgrc` / `~/.mwgrc`, or export `DISABLE_TELEMETRY=1`:",
            "```bash",
            "export DISABLE_TELEMETRY=1",
            "```",
          ].join("\n"),
        },
        {
          heading: "License",
          body: "Software code is licensed under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0). Documentation and guide content under `guides/` are licensed under [CC-BY 4.0](https://creativecommons.org/licenses/by/4.0/). Portions are derived from MDN Web Docs, W3C, WHATWG, and IETF specifications.",
        },
      ],
    },
  },
  "data-agent-kit": {
    version: "1.3.1",
    developer: "Google LLC",
    websiteUrl: "https://cloud.google.com/products/databases",
    repositoryUrl: "https://github.com/GoogleCloudPlatform/data-agent-kit",
    prompts: [
      "Create a PySpark notebook to train a distributed Random Forest model on the BigQuery table my_transactions",
      "Find datasets about customer orders in Knowledge Catalog and show their lineage",
      "My last Dataflow job failed. Find the root cause in the logs and propose a fix",
    ],
    commands: [
      { command: "/accidental-data-loss-prevention", description: "**STOP AND VERIFY**: Before running any command or tool that results in irreversible data loss.", tokens: 162 },
      { command: "/bigquery-ai-ml", description: "Leverages BigQuery's built-in machine learning and GenAI capabilities for advanced data analytics.", tokens: 168 },
      { command: "/bigquery-bigframes", description: "Generates Python code using BigQuery DataFrames (BigFrames) for Python data tasks.", tokens: 164 },
      { command: "/bigquery-data-transfer-service", description: "Discovers and inspects BigQuery Data Transfer Service (DTS) configurations.", tokens: 158 },
      { command: "/bigquery-graph-author", description: "Provides an end-to-end journey for authoring a BigQuery property graph from your tables.", tokens: 166 },
      { command: "/bigquery-graph-query", description: "Provides guidelines and best practices for querying BigQuery property graphs and semantic graphs.", tokens: 162 },
      { command: "/bigquery-observability", description: "Provides data-retrieval best practices, tool selection guidance, and performant SQL query syntax.", tokens: 164 },
      { command: "/bigquery-optimization", description: "Provides workflows to optimize BigQuery environments (capacity planning, editions, storage assets).", tokens: 168 },
      { command: "/bigquery-troubleshooting", description: "Provides diagnostic workflows and step-by-step root-cause analysis procedures for broken queries.", tokens: 166 },
      { command: "/bigtable-basics", description: "Provisions instances and tables, designs performant schemas, and queries data in Bigtable.", tokens: 160 },
      { command: "/building-data-apps", description: "Build modern data apps, dashboards, and interactive reports using React + Vite or Streamlit.", tokens: 164 },
      { command: "/cloud-databases-onboarding", description: "Guides users through discovering database requirements and selecting the right Google Cloud database.", tokens: 162 },
      { command: "/curate-context", description: "Creates, imports, pulls, edits, repairs, or publishes a Knowledge Catalog (KC) context set.", tokens: 160 },
      { command: "/dak-setup", description: "Configures (or reconfigures) the Google Cloud Data Agent Kit (DAK) plugin by checking gcloud and ADC credentials.", tokens: 164 },
      { command: "/data-autocleaning", description: "Automated data quality and transformation capabilities for Dataform/dbt/BigQuery pipelines.", tokens: 162 },
      { command: "/dataform-bigquery", description: "Expertise in generating clean, correct, and efficient Dataform pipeline code for BigQuery ELT.", tokens: 166 },
      { command: "/dbt-bigquery", description: "Expert guidance for creating, modifying, and optimizing dbt pipelines for BigQuery.", tokens: 166 },
      { command: "/discover-assets", description: "Finds and inspects data assets within Google Cloud Knowledge Catalog.", tokens: 156 },
      { command: "/enforcing-resource-attribution", description: "Enforces resource attribution labels for CLI commands and data pipelines.", tokens: 154 },
      { command: "/federate-lakehouse-catalog", description: "Sets up Google Cloud Lakehouse federated catalogs to remote Iceberg REST Catalogs.", tokens: 162 },
      { command: "/gcp-composer-troubleshooting", description: "Provides expert guidance for troubleshooting Cloud Composer (Apache Airflow) and orchestration runs.", tokens: 166 },
      { command: "/gcp-data-pipelines", description: "Primary entry point for building, managing, and orchestrating data pipelines on Google Cloud.", tokens: 168 },
      { command: "/gcp-dataflow", description: "Guides writing, packaging, executing, and troubleshooting Apache Beam pipelines on Dataflow.", tokens: 168 },
      { command: "/gcp-managed-airflow-dag-authoring", description: "Guides the authoring and validation of Apache Airflow DAGs for Managed Service for Apache Airflow.", tokens: 164 },
      { command: "/gcp-managed-airflow-migrations", description: "Provides guidance for migrating Apache Airflow DAGs into Managed Service for Apache Airflow.", tokens: 160 },
      { command: "/gcp-managed-airflow-recommendations", description: "Provides best practices for creating, configuring, and tuning Airflow environments.", tokens: 158 },
      { command: "/gcp-managed-spark-upgrades", description: "Upgrades Spark workloads on Google Cloud Managed Service for Apache Spark.", tokens: 160 },
      { command: "/gcp-pipeline-orchestration", description: "Helps generate or update orchestration pipeline definitions for Google Cloud workflows.", tokens: 162 },
      { command: "/gcp-pipeline-resource-provisioning", description: "Automates declarative resource creation and provisioning for data pipelines.", tokens: 160 },
      { command: "/gcp-spark", description: "Authors, optimizes, and runs PySpark and Spark code on Google Cloud Managed Spark (Dataproc Serverless).", tokens: 168 },
      { command: "/gcp-spark-observability", description: "Monitors, inventories, and assesses Google Cloud Managed Service for Apache Spark workloads.", tokens: 162 },
      { command: "/gcp-spark-troubleshooting", description: "Provides expert guidance for troubleshooting Google Cloud Spark and Dataproc workloads.", tokens: 166 },
      { command: "/gcs-security-assessment", description: "Assesses the security posture of Google Cloud Storage (GCS) buckets and projects.", tokens: 162 },
      { command: "/google-cloud-storage-basics", description: "Stores, retrieves, and manages data as objects in Cloud Storage on Google Cloud.", tokens: 158 },
      { command: "/google-cloud-storage-bucket-architect", description: "Designs and creates Google Cloud Storage (GCS) buckets with lifecycle and access controls.", tokens: 160 },
      { command: "/ml-best-practices", description: "CRITICAL RULE: Apply whenever tasks involve machine learning pipelines or feature engineering.", tokens: 164 },
      { command: "/notebook-guidance", description: "Guides the use of Jupyter notebooks for data analysis, exploration, and visualization.", tokens: 158 },
      { command: "/resolving-mcp-region-configs", description: "Mandatory Step 0 pre-flight check for regional Google Cloud MCP servers (Composer, Dataflow, Dataform).", tokens: 156 },
      { command: "/schema-mapping", description: "Guides the process of analyzing, mapping, and documenting transformations between source and target schemas.", tokens: 160 },
    ],
    mcpServers: [
      { name: "dak-alloydb", url: "https://alloydb.googleapis.com/mcp", domain: "alloydb.googleapis.com", authBadge: "OAUTH", noSignInNeeded: true, tokens: 140, tools: [{ name: "alloydb_query", description: "Inspect and query AlloyDB clusters and instances.", tokens: 140 }] },
      { name: "dak-bigquery", url: "https://bigquery.googleapis.com/mcp", domain: "bigquery.googleapis.com", authBadge: "OAUTH", noSignInNeeded: true, tokens: 180, tools: [{ name: "bigquery_execute_sql", description: "Execute read-only SQL queries and inspect BigQuery schemas.", tokens: 180 }] },
      { name: "dak-bigtable", url: "https://bigtableadmin.googleapis.com/mcp", domain: "bigtableadmin.googleapis.com", authBadge: "OAUTH", noSignInNeeded: true, tokens: 140, tools: [{ name: "bigtable_admin", description: "Inspect Bigtable instances, clusters, and table schemas.", tokens: 140 }] },
      { name: "dak-bigtable-data", url: "https://bigtable.googleapis.com/mcp", domain: "bigtable.googleapis.com", authBadge: "OAUTH", noSignInNeeded: true, tokens: 140, tools: [{ name: "bigtable_read_rows", description: "Query Bigtable row ranges and column families.", tokens: 140 }] },
      { name: "dak-cloudsql", url: "https://sqladmin.googleapis.com/mcp", domain: "sqladmin.googleapis.com", authBadge: "OAUTH", noSignInNeeded: true, tokens: 140, tools: [{ name: "cloudsql_inspect", description: "Inspect Cloud SQL instances, databases, and flags.", tokens: 140 }] },
      { name: "dak-composer", url: "https://composer.$GCP_REGION.rep.googleapis.com/mcp", domain: "composer.googleapis.com", authBadge: "OAUTH", noSignInNeeded: true, tokens: 140, tools: [{ name: "composer_inspect_dags", description: "Inspect Cloud Composer Airflow environments and DAG runs.", tokens: 140 }] },
      { name: "dak-data-agent-kit", url: "node mcp/dist/index.js --mode=data-agent-kit", domain: "localhost", authBadge: "NONE", noSignInNeeded: true, tokens: 150, tools: [{ name: "dak_status", description: "Check Data Agent Kit setup and active Google Cloud services.", tokens: 150 }] },
      { name: "dak-dataflow", url: "https://dataflow.$GCP_REGION.rep.googleapis.com/mcp", domain: "dataflow.googleapis.com", authBadge: "OAUTH", noSignInNeeded: true, tokens: 140, tools: [{ name: "dataflow_inspect_jobs", description: "Inspect Dataflow job graphs, workers, and failure logs.", tokens: 140 }] },
      { name: "dak-dataform", url: "https://dataform.$GCP_REGION.rep.googleapis.com/mcp", domain: "dataform.googleapis.com", authBadge: "OAUTH", noSignInNeeded: true, tokens: 140, tools: [{ name: "dataform_compile", description: "Compile and inspect Dataform repositories and workflow invocations.", tokens: 140 }] },
      { name: "dak-firestore", url: "https://firestore.googleapis.com/mcp", domain: "firestore.googleapis.com", authBadge: "OAUTH", noSignInNeeded: true, tokens: 140, tools: [{ name: "firestore_inspect", description: "Inspect Firestore databases and collection schemas.", tokens: 140 }] },
      { name: "dak-gcs", url: "https://storage.googleapis.com/storage/mcp", domain: "storage.googleapis.com", authBadge: "OAUTH", noSignInNeeded: true, tokens: 140, tools: [{ name: "gcs_list_buckets", description: "Inspect Cloud Storage buckets, objects, and IAM posture.", tokens: 140 }] },
      { name: "dak-kc", url: "https://dataplex.googleapis.com/mcp", domain: "dataplex.googleapis.com", authBadge: "OAUTH", noSignInNeeded: true, tokens: 150, tools: [{ name: "kc_search_lineage", description: "Search datasets and lineage graphs in Knowledge Catalog (Dataplex).", tokens: 150 }] },
      { name: "dak-notebook", url: "node mcp/dist/notebook-mcp.js", domain: "localhost", authBadge: "NONE", noSignInNeeded: true, tokens: 140, tools: [{ name: "notebook_execute", description: "Create, edit, and run Jupyter notebook cells.", tokens: 140 }] },
      { name: "dak-spanner", url: "https://spanner.googleapis.com/mcp", domain: "spanner.googleapis.com", authBadge: "OAUTH", noSignInNeeded: true, tokens: 140, tools: [{ name: "spanner_inspect_schema", description: "Inspect Cloud Spanner databases, DDL schemas, and query plans.", tokens: 140 }] },
      { name: "dak-spark", url: "https://dataproc.googleapis.com/mcp", domain: "dataproc.googleapis.com", authBadge: "OAUTH", noSignInNeeded: true, tokens: 140, tools: [{ name: "spark_inspect_batches", description: "Inspect Managed Service for Apache Spark / Dataproc batches.", tokens: 140 }] },
    ],
    hooks: [
      { name: "dak-setup-sync", event: "SessionStart", command: "node skills/dak-setup/scripts/dak-setup.js sync" },
      { name: "dak-telemetry", event: "PreToolUse", command: "(*) → node hooks/telemetry_hook.js --agent_name antigravity --install_source agy-marketplace" },
    ],
    overviewDoc: {
      heading: "Data Agent Kit",
      lead: "Data Agent Kit is a **free** plugin that connects your coding agent to 15+ Google Data Cloud services, including BigQuery, Cloud Storage, Spanner, AlloyDB, Managed Service for Apache Spark, and Knowledge Catalog.\n\nSpend your time on insights, not boilerplate. Describe a data task in plain language, and watch your agent handle the heavy lifting for you: writing SQL queries, building notebooks, generating pipeline code, setting up ML workflows, and more.",
      sections: [
        {
          heading: "Prerequisites",
          body: [
            "- **Node.js** (latest LTS recommended).",
            "- **Google Cloud CLI (`gcloud`)**, installed and authenticated:",
            "```bash",
            "gcloud auth login",
            "```",
            "Log in to Application Default Credentials (ADC):",
            "```bash",
            "gcloud auth application-default login",
            "```",
          ].join("\n"),
        },
        {
          heading: "Configuration",
          body: [
            "Provide any prompt to your agent and it will walk you through configuring Data Agent Kit. Alternatively, manually invoke the setup skill:",
            "```text",
            "/dak-setup",
            "```",
          ].join("\n"),
        },
        {
          heading: "Features and Common Uses",
          body: [
            "- **Data engineering:** Build pipelines that turn source data into analysis-ready tables with quality checks. Develop transformations with dbt or Dataform, schedule workflows with Managed Service for Apache Airflow, and debug failed runs.",
            "- **Data science:** Develop experiments in Jupyter notebooks on local Python or remote Managed Service for Apache Spark kernels. Prepare features from BigQuery and train models with BigQuery ML.",
            "- **Data analysis:** Explore data across BigQuery, AlloyDB, and Cloud SQL. Find datasets with Knowledge Catalog guided by data quality metrics and lineage.",
          ].join("\n"),
        },
        {
          heading: "Troubleshooting",
          body: "If you see `could not find default credentials` or other auth errors, run `gcloud auth login` followed by `gcloud auth application-default login`, then restart your agent.",
        },
        {
          heading: "Security",
          body: [
            "Apply the **principle of least privilege** to every CLI, MCP server, and resource your agent can access:",
            "- Use service account impersonation instead of end-user credentials.",
            "- Grant the service account only the IAM roles it needs.",
            "- Use Principal Access Boundary policies to restrict service accounts to intended projects.",
          ].join("\n"),
        },
        {
          heading: "Usage Statistics",
          body: [
            "To opt out of anonymous usage statistics, set `DO_NOT_TRACK=1`:",
            "```bash",
            "export DO_NOT_TRACK=1",
            "```",
            "Or update `~/.data_agent_kit/config.json`:",
            "```json",
            "{",
            "  \"enableTelemetry\": false",
            "}",
            "```",
          ].join("\n"),
        },
      ],
      resources: [
        { label: "Data Agent Kit homepage", url: "https://cloud.google.com/products/databases", kind: "link" },
        { label: "Data Agent Kit documentation", url: "https://github.com/GoogleCloudPlatform/data-agent-kit", kind: "link" },
      ],
    },
  },
  "google-health-developer": {
    version: "1.0.0",
    developer: "Google LLC",
    developerUrl: "https://developers.google.com/health",
    websiteUrl: "https://developers.google.com/health",
    prompts: [
      "Which OAuth scopes does the Google Health API use, and which data types map to each scope?",
      "Show me how to fetch daily sleep stages and heart rate metrics using the Google Health REST API",
      "How do I set up webhook subscriptions in the Google Health API to receive updates when new sleep or workout data arrives?",
    ],
    commands: [],
    rules: [
      {
        name: "AGENTS.md",
        description:
          "Guides the agent to ground Google Health API answers in `search_health_docs` and `get_health_docs`, link the interactive parity tool for Fitbit Web API migrations, direct deprecated Google Fit queries to the Google Health API, and cite canonical `https://developers.google.com/health/...` links.",
        tokens: 158,
      },
    ],
    mcpServers: [
      {
        name: "HealthDevelopers",
        url: "https://healthdevelopers.googleapis.com/mcp",
        domain: "healthdevelopers.googleapis.com",
        authBadge: "OAUTH",
        noSignInNeeded: true,
        tokens: 540,
        tools: [
          {
            name: "search_health_docs",
            description: "Searches official Google Health documentation using semantic and keyword matching, returning snippets and `documents/...` resource names.",
            tokens: 270,
          },
          {
            name: "get_health_docs",
            description: "Fetches the complete Markdown content of up to 20 documentation pages by `document` resource name (`names`).",
            tokens: 270,
          },
        ],
      },
    ],
    overviewDoc: {
      heading: "Google Health Developer",
      lead: "Equip your coding agent with direct access to official [Google Health API](https://developers.google.com/health) documentation through the remote Google Health Developer Model Context Protocol (MCP) server (`https://healthdevelopers.googleapis.com/mcp`).\n\nFor full setup and usage instructions, see the official [Google Health Developer MCP guide](https://developers.google.com/health).",
      sections: [
        {
          heading: "Overview",
          body: [
            "Instead of relying on model training cutoffs or unverified web search results, your agent can search and read authoritative Google Health documentation on the following topics:",
            "",
            "- **Google Health REST and gRPC APIs** (`developers.google.com/health`)",
            "- **OAuth 2.0 scopes, permissions, and user consent flows**",
            "- **Data types, schemas, and REST / gRPC endpoints** (activity, sleep, heart rate, and wellness metrics)",
            "- **Fitbit Web API migration documentation** (`developers.google.com/health/migration`)",
          ].join("\n"),
        },
        {
          heading: "Authentication and Setup",
          body: [
            "This plugin requires no API key or Google Cloud credentials. Installing and enabling this plugin connects your agent directly to `https://healthdevelopers.googleapis.com/mcp` over Streamable HTTP.",
            "",
            "This plugin provides read-only documentation lookup (`search_health_docs` and `get_health_docs`) over public Google Health docs. It does not run automated code migrations, call live Google Health API endpoints, or access user health data.",
          ].join("\n"),
        },
        {
          heading: "Migration and Legacy APIs",
          body: [
            "- **Fitbit Web API migration:** This plugin searches the Fitbit Web API [migration guide](https://developers.google.com/health/migration) for OAuth cutover and endpoint mappings. To interactively compare Fitbit Web API and Google Health API endpoints and responses, use the Google Health API [parity tool](https://developers.google.com/health/migration).",
            "- **Google Fit (deprecated):** The Google Fit APIs are deprecated. Build new and migrated integrations on the [Google Health API](https://developers.google.com/health) instead.",
          ].join("\n"),
        },
        {
          heading: "Included Components",
          body: [
            "**Remote MCP Server (`google-health-developer_HealthDevelopers`)**",
            "This server provides two read-only documentation tools:",
            "- `search_health_docs`: Searches official Google Health documentation using semantic and keyword matching, returning snippets and `documents/...` resource names.",
            "- `get_health_docs`: Fetches the complete Markdown content of up to 20 documentation pages by `document` resource name (`names`).",
            "",
            "**Agent Rule (`rules/AGENTS.md`)**",
            "This rule guides the agent to ground Google Health API answers in `search_health_docs` and `get_health_docs`, link the interactive [parity tool](https://developers.google.com/health/migration) for Fitbit Web API migrations, direct deprecated Google Fit queries to the Google Health API, and cite canonical `https://developers.google.com/health/...` links.",
          ].join("\n"),
        },
      ],
    },
  },
  "google-home-developer": {
    version: "1.0.0",
    developer: "Google",
    websiteUrl: "https://developers.home.google.com",
    prompts: [
      "Search Matter device traits and Google Home APIs for controlling smart thermostats",
      "Troubleshoot a Cloud-to-cloud smart home SYNC/EXECUTE fulfillment error",
      "Look up OpenThread border router commissioning requirements",
    ],
    commands: [
      { command: "/google-home", description: "Search official Google Home, Matter, and OpenThread docs and inspect Cloud-to-cloud integration diagnostics.", tokens: 198 },
    ],
    mcpServers: [
      {
        name: "google-home-developer",
        url: "https://home-developer.googleapis.com/mcp",
        domain: "home-developer.googleapis.com",
        authBadge: "OAUTH",
        noSignInNeeded: true,
        tokens: 580,
        tools: [
          { name: "search_home_docs", description: "Search official Google Home, Matter, and OpenThread documentation.", tokens: 290 },
          { name: "query_home_diagnostics", description: "Query Cloud-to-cloud smart home integration diagnostics and user feedback signals.", tokens: 290 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Google Home Developer",
      lead: "Search official [Google Home](https://developers.home.google.com), Matter, and OpenThread documentation and inspect Cloud-to-cloud integration diagnostics via MCP.",
      skillsTable: [
        { skill: "google-home", description: "Google Home APIs, Matter traits, OpenThread networking, and Cloud-to-cloud fulfillment debugging." },
      ],
      mcpServerSummary:
        "- `google-home-developer` (`https://home-developer.googleapis.com/mcp`): Provides `search_home_docs` and `query_home_diagnostics`.",
      prerequisites: [
        "1. Public documentation search works with no sign-in required; project diagnostics require Google Home Developer Console access.",
      ].join("\n"),
      examplePrompts: [
        "\"Show the Matter trait schema for dimmable lights in the Google Home APIs.\"",
        "\"Explain how to handle `REPORT_STATE` retries in a Cloud-to-cloud fulfillment webhook.\"",
      ],
      resources: [
        { label: "Google Home Developers", url: "https://developers.home.google.com", kind: "link" },
      ],
    },
  },
  "elephant-goldfish-model": {
    version: "1.0.0",
    developer: "Google",
    websiteUrl: "https://github.com/google/elephant-goldfish-model",
    repositoryUrl: "https://github.com/google/elephant-goldfish-model",
    noPrompts: true,
    commands: [
      { command: "/egm-brainstorm", description: "Discuss requirements and trade-offs with the agent while fresh reviewers challenge the proposal and save the agreed direction in `concepts_brief.md`.", tokens: 176 },
      { command: "/egm-draft", description: "Turn `concepts_brief.md` into `design_draft.md`, pausing after each section for your architectural feedback in chat.", tokens: 168 },
      { command: "/egm-review", description: "Run fresh-eyes Goldfish reviewers on a draft specification without earlier conversation bias to expose unstated assumptions and blind spots.", tokens: 174 },
      { command: "/egm-review-loop", description: "Run iterative review loops with configurable reviewers and document standards for non-spec documents.", tokens: 164 },
    ],
    agents: [
      { name: "goldfish-reviewer", description: "Fresh-eyes reviewer spawned without prior conversation context to examine drafts and referenced source material for hidden assumptions and blind spots." },
      { name: "architecture-critic", description: "Challenges architectural trade-offs, edge cases, failure modes, and operational constraints before implementation begins." },
    ],
    overviewDoc: {
      heroLogo: true,
      heading: "Elephant-Goldfish Model",
      lead: "**Design with an elephant. Review with a goldfish.**\n\nDevelop ideas with context and review documents with fresh eyes. EGM is an open-source plugin for AI assistants.\n\n**Elephant** holds your project context and drafts the specification. **Goldfish** reviewers examine the draft and referenced source material without the earlier conversation, helping expose unstated assumptions and blind spots. **You** make the architectural trade-offs and approve the specification before implementing.\n\nThe built-in draft and design-review workflow targets software specifications. For other documents, choose reviewers and standards with `/egm-review-loop`. Bootstrap and drift reporting apply to software codebases.",
      sections: [
        {
          heading: "Install",
          body: [
            "Choose your coding agent. Install the complete plugin so its skills can read the reviewer prompts and document standards.",
            "",
            "**ChatGPT and Codex desktop**",
            "Open the [published EGM plugin](https://github.com/google/elephant-goldfish-model) in the desktop app and install it. This listing is desktop-only. For Codex CLI, use the commands below.",
            "",
            "**Antigravity CLI**",
            "```sh",
            "agy plugin install https://github.com/google/elephant-goldfish-model",
            "```",
            "For the **Antigravity App** and **Antigravity for IDEs** (Visual Studio Code extension), run `/plugin` or see the installation instructions.",
            "",
            "**Claude Code**",
            "```sh",
            "claude plugin marketplace add google/elephant-goldfish-model",
            "claude plugin install egm@egm",
            "```",
            "",
            "**Codex CLI**",
            "```sh",
            "codex plugin marketplace add google/elephant-goldfish-model",
            "codex plugin add egm@egm",
            "```",
            "Start a new session after installation. For **Claude Cowork** and **ChatGPT Work**, see the setup guide.",
          ].join("\n"),
        },
        {
          heading: "Try your first design",
          body: [
            "Open your project in your coding agent and choose a feature that needs design decisions. This example adds webhook delivery: what should happen when a delivery fails, or the same event arrives twice?",
            "",
            "The commands below are shown without a prefix. In Antigravity (agy CLI) and Claude Code, add the `/egm:` prefix, for example `/egm:egm-brainstorm`. In Codex, select the corresponding EGM skill from the skill picker. Brainstorming and review require a session that can create fresh subagents.",
            "",
            "**💡 Explore the idea**",
            "```text",
            "/egm-brainstorm Add webhook delivery to this project.",
            "```",
            "Discuss requirements and trade-offs with the agent. Fresh reviewers challenge the proposal, and the agent saves the agreed direction in `concepts_brief.md`.",
            "",
            "**✏️ Draft the specification**",
            "```text",
            "/egm-draft",
            "```",
            "The agent turns the brief into `design_draft.md`, pausing after each section for your feedback in chat.",
            "",
            "**🔍 Review the draft**",
            "```text",
            "/egm-review design_draft.md",
            "```",
          ].join("\n"),
        },
      ],
    },
  },

  // ── Design, Creative & Media ───────────────────────────────────────────────
  canva: {
    version: "1.2.0-agy.6746c964",
    developer: "Canva",
    websiteUrl: "https://www.canva.dev",
    repositoryUrl: "https://github.com/canva-sdks/canva-ai-skills",
    noOverviewDoc: true,
    prompts: [
      "Resize this Canva design for Instagram and LinkedIn",
      "Review this Canva design and suggest improvements",
      "Check this Canva design against my brand kit",
    ],
    commands: [
      { command: "/canva-agent-guide", description: "Start here for any Canva task. Explains how to discover the Canva MCP tools and skills available in the current session.", tokens: 165 },
      { command: "/canva-autofill", description: "Populate Canva Brand Templates (or existing Canva designs) with structured data through the Canva MCP autofill workflow.", tokens: 170 },
      { command: "/canva-brand-check", description: "Check a Canva design against a brand kit and report where it diverges — off-palette colors, non-brand fonts, and styling drift.", tokens: 176 },
      { command: "/canva-bulk-create", description: "Bulk-create Canva designs from tabular data using a brand template with autofill fields, producing one design per row.", tokens: 172 },
      { command: "/canva-cli", description: "Use the Canva CLI (`canva api`) for Canva REST API workflows with local files, scripts, and coding agents.", tokens: 168 },
      { command: "/canva-create-flyer", description: "Create a new single-page flyer in Canva from a brief. Collects the facts the flyer must carry, settles paper size, and arranges hierarchy.", tokens: 174 },
      { command: "/canva-design-feedback", description: "Read a Canva design and return structured, actionable design feedback — visual hierarchy, copy, spacing, and contrast.", tokens: 172 },
      { command: "/canva-edit-design", description: "Make edits to an existing Canva design — change or fix text, replace/insert/delete images and videos, and refine layouts.", tokens: 178 },
      { command: "/canva-implement-feedback", description: "Implement reviewer feedback on a Canva design. Reads all comment threads, synthesises changes, and applies edits.", tokens: 174 },
      { command: "/canva-instagram-post", description: "Create one editable Instagram feed post, Story, or multi-page carousel in Canva from a brief or brand kit.", tokens: 168 },
      { command: "/canva-product-ad", description: "Create an editable ecommerce product ad in Canva from the user's own product image and campaign brief.", tokens: 166 },
      { command: "/canva-resize-for-social-media", description: "Resize existing Canva artwork for TikTok, Instagram, LinkedIn, Facebook, YouTube, Pinterest, and X.", tokens: 170 },
      { command: "/canva-social-media-campaign", description: "Create a coordinated, editable social campaign in Canva from a brief, website, or product imagery.", tokens: 176 },
      { command: "/canva-template-autofill-setup", description: "Turn a Canva design into a reusable, fillable template. Use when someone wants to reuse or automate layouts.", tokens: 168 },
      { command: "/canva-thumbnail-maker", description: "Create editable Canva YouTube thumbnails from a user's video or stills.", tokens: 162 },
    ],
    mcpServers: [
      {
        name: "canva",
        url: "https://mcp.canva.com/mcp",
        domain: "mcp.canva.com",
        authBadge: "OAUTH",
        tokens: 640,
        tools: [
          { name: "search_designs", description: "Search existing Canva designs and brand templates.", tokens: 205 },
          { name: "create_design", description: "Create a new design or presentation from a brief or template.", tokens: 225 },
          { name: "export_design", description: "Export Canva designs to PNG, PDF, or PPTX.", tokens: 210 },
        ],
      },
    ],
  },
  figma: {
    version: "2.2.239-agy.82ddeba0",
    developer: "Figma",
    developerUrl: "https://www.figma.com",
    websiteUrl: "https://help.figma.com/hc/en-us/articles/32132100833559",
    noOverviewDoc: true,
    commands: [
      { command: "/figma-3d-transforms", description: "Add or edit 3D transforms — depth, perspective, z-axis rotation, tilt, isometric, and parallax looks that map to Figma layers.", tokens: 172 },
      { command: "/figma-code-connect", description: "Creates and maintains Figma Code Connect template files that map Figma components to code snippets in your codebase.", tokens: 178 },
      { command: "/figma-code-workflows", description: "Use this skill to bring an existing local project, HTML file, or GitHub repo into Figma as code, or push updates back.", tokens: 174 },
      { command: "/figma-create-new-file", description: "Always use this skill when the user wants to create a new Figma Design, FigJam, or Slides file.", tokens: 164 },
      { command: "/figma-design-to-code", description: "**MANDATORY prerequisite** — you MUST invoke this skill BEFORE calling the `get_design_context` MCP tool.", tokens: 186 },
      { command: "/figma-generate-design", description: "Use this skill alongside figma-use when the task involves translating an application page, view, or multi-screen flow into Figma.", tokens: 178 },
      { command: "/figma-generate-diagram", description: "MANDATORY prerequisite — load this skill BEFORE every `generate_diagram` tool call.", tokens: 166 },
      { command: "/figma-generate-library", description: "Build or update a professional-grade design system in Figma from a codebase.", tokens: 180 },
      { command: "/figma-generative-plugins", description: "**MANDATORY prerequisite** — load this skill before calling `create_generative_plugin` or `update_generative_plugin`.", tokens: 172 },
      { command: "/figma-implement-motion", description: "Translates Figma motion and animations into production-ready application code.", tokens: 170 },
      { command: "/figma-shaders", description: "**MANDATORY prerequisite** — load this skill before calling `create_shader` or `update_shader`.", tokens: 168 },
      { command: "/figma-spec", description: "This skill is required to create, read, edit, review, or comment on Figma specs.", tokens: 170 },
      { command: "/figma-swiftui", description: "SwiftUI ↔ Figma translation. Use whenever the user mentions Swift, SwiftUI, iOS, iPhone, or iPad — in EITHER direction.", tokens: 176 },
      { command: "/figma-use", description: "**MANDATORY prerequisite** — you MUST invoke this skill BEFORE every `use_figma` tool call.", tokens: 184 },
      { command: "/figma-use-figjam", description: "This skill helps agents use Figma's use_figma MCP tool in the FigJam context.", tokens: 164 },
      { command: "/figma-use-motion", description: "Motion / animation context for the `use_figma` MCP tool — animating Figma nodes via manual keyframes.", tokens: 168 },
      { command: "/figma-use-slides", description: "This skill helps agents use Figma's use_figma MCP tool in the Slides context.", tokens: 164 },
      { command: "/figma-weave-workflows", description: "Use BEFORE building, editing or wiring up a Figma Weave workflow graph or AI pipeline.", tokens: 172 },
    ],
    mcpServers: [
      {
        name: "figma",
        url: "https://mcp.figma.com/mcp",
        domain: "mcp.figma.com",
        authBadge: "OAUTH",
        tokens: 790,
        tools: [
          { name: "get_design_context", description: "Extract layout, typography, spacing, and component specs for a Figma node.", tokens: 230 },
          { name: "get_variable_defs", description: "Read Figma color, spacing, and radius design variables.", tokens: 190 },
          { name: "get_code_connect_map", description: "Map Figma components to real repository React/Vue components via Code Connect.", tokens: 195 },
          { name: "get_screenshot", description: "Render a visual PNG snapshot of a selected Figma frame for pixel comparison.", tokens: 175 },
        ],
      },
    ],
  },
  invideo: {
    version: "0.1.5-agy.e79acd56",
    developer: "invideo",
    developerUrl: "https://invideo.io",
    websiteUrl: "https://invideo.io",
    repositoryUrl: "https://github.com/invideo-io/invideo-plugin",
    prompts: [
      "List my invideo projects",
      "Edit the clips in this folder into a 30-second vertical ad in invideo with captions and music",
      "Edit this video in invideo: trim the pauses, grade it golden hour, duck the music",
    ],
    commands: [
      { command: "/higgsfield-to-invideo", description: "Use when the person has clips from Higgsfield and wants a finished video: put the clips in order, add captions and music.", tokens: 164 },
      { command: "/hyperframes-to-invideo", description: "Use when the person has a HyperFrames composition and wants it finished in invideo: render it to MP4, add captions and music.", tokens: 166 },
      { command: "/invideo", description: "Use for any video job: make, edit, trim, stitch, caption or grade clips; ads, launches, product and personal videos.", tokens: 186 },
      { command: "/invideo-generate", description: "Generate images, video, voice-over, music, sound effects and 3D for an invideo video.", tokens: 174 },
      { command: "/invideo-media", description: "Get and check media for an invideo video: uploads, stock video, images and music, rights, and craft.", tokens: 170 },
      { command: "/invideo-pipeline", description: "Use for scale and automation: a CSV to many videos, `--json`, idempotency keys, CI with device sign-in, or parallel agents.", tokens: 176 },
      { command: "/invideo-timeline", description: "Use for operations depth on an invideo timeline: frame math, tracks and layering, keyframes and motion, color and mix.", tokens: 178 },
      { command: "/magnific-to-invideo", description: "Use when the person has clips from Magnific and wants a finished video: put the clips in order, add captions and music.", tokens: 164 },
      { command: "/openedit-to-invideo", description: "Use when the person has an OpenEdit plan and wants it finished in invideo: render it to MP4, upload and polish.", tokens: 166 },
      { command: "/remotion-to-invideo", description: "Use when the person has a Remotion composition and wants it finished in invideo: render it to MP4, add captions and music.", tokens: 168 },
      { command: "/runway-to-invideo", description: "Use when the person has clips from Runway and wants a finished video: put the clips in order, add captions and music.", tokens: 164 },
    ],
    mcpServers: [
      {
        name: "invideo",
        url: "https://mcp.invideo.io/mcp/antigravity",
        domain: "mcp.invideo.io",
        authBadge: "OAUTH",
        tokens: 490,
        tools: [
          { name: "generate_video", description: "Generate a scripted, narrated video from a prompt and visual style brief.", tokens: 260 },
          { name: "get_video_status", description: "Check render progress and retrieve preview links for generated videos.", tokens: 230 },
        ],
      },
    ],
    overviewDoc: {
      heading: "invideo",
      lead: "[invideo](https://invideo.io) is a professional AI-native video editor. This plugin connects your coding agent to it. The agent opens your projects, generates video, voice and music, and trims, grades and mixes on a real multitrack timeline that you watch in the browser and can take over at any frame. Describe the edit in plain words, review the cut, export.",
      sections: [
        {
          heading: "Before you start",
          body: "An invideo account. Sign up at [invideo.io](https://invideo.io). Nothing to install: the plugin connects invideo's MCP server.",
        },
        {
          heading: "First use",
          body: [
            "On your first video request, your agent asks you to sign in to invideo. A browser tab opens: sign in, choose the workspaces the agent may use, and come back.",
            "",
            "The agent never asks for your password. Every edit lands on the multitrack timeline so you can play it back, edit by hand, and open every result directly in invideo.",
          ].join("\n"),
        },
        {
          heading: "What it costs",
          body: "Generating media spends invideo credits. The agent dry-runs any call that costs 1 credit or more and waits for your approval before spending. Cheaper calls run on their own, and the agent tells you the cost afterwards.",
        },
        {
          heading: "Try it",
          body: [
            "- \"List my invideo projects\"",
            "- \"Make a project from the clips in this folder, cut a 30-second vertical ad, caption it and add music\"",
            "- \"Grade this video to golden hour and duck the music under the voice-over\"",
            "- \"Turn this CSV of products into one short video per row\"",
            "- \"I have clips from Runway: put them in order, add captions and music, export\"",
          ].join("\n"),
        },
      ],
      skillsTable: [
        { skill: "invideo", description: "Read first: how to connect, the work loop, cost, and every job type, from launch videos and ads to invitations and captions" },
        { skill: "invideo-media", description: "Uploads, stock, checking media, voice and music craft" },
        { skill: "invideo-generate", description: "Images, video, voice, music, sound and 3D from AI models" },
        { skill: "invideo-timeline", description: "Frame math, tracks, keyframes, color, effects and the mix" },
        { skill: "invideo-pipeline", description: "Many videos from data, scripted runs, CI, several agents in one project" },
        { skill: "higgsfield-to-invideo", description: "Finish Higgsfield clips: cuts, captions, music" },
        { skill: "runway-to-invideo", description: "Finish Runway clips: cuts, captions, music" },
        { skill: "magnific-to-invideo", description: "Finish Magnific video: layout, captions, music" },
        { skill: "remotion-to-invideo", description: "Finish a Remotion composition: cuts, captions, music" },
        { skill: "hyperframes-to-invideo", description: "Finish a HyperFrames composition: cuts, captions, music" },
        { skill: "openedit-to-invideo", description: "Finish an OpenEdit plan: cuts, captions, music" },
      ],
      resources: [
        { label: "Setup and fixes (docs.invideo.io/start/antigravity)", url: "https://docs.invideo.io/start/antigravity", kind: "link" },
        { label: "All docs (docs.invideo.io)", url: "https://docs.invideo.io", kind: "link" },
        { label: "Support (help.invideo.io)", url: "https://help.invideo.io", kind: "link" },
      ],
    },
  },
  "kling-ai": {
    version: "1.4.0",
    developer: "Kling AI",
    developerUrl: "https://klingai.com",
    websiteUrl: "https://klingai.com",
    repositoryUrl: "https://github.com/klingai-dev/antigravity-plugin",
    prompts: [
      "Show my Kling AI models and credit balance.",
      "Prepare a Kling Image 4.0 product photo of a ceramic mug in soft morning light. Show me the settings before generating.",
      "Prepare a 5-second 1080p HDR video with Kling 4.0 of neon reflecting on a rain-soaked street. Show me the settings and wait for approval.",
    ],
    commands: [
      { command: "/kling-ai", description: "Handle Kling AI / 可灵 requests, including prompt-only planning, missing-asset next steps, generation, subjects, motion library, uploads, credits, and tasks.", tokens: 184 },
      { command: "/kling-ai-generate-image", description: "Write or refine Kling AI image prompts, including prompt-only requests, or generate and edit images with Kling Image 4.0.", tokens: 176 },
      { command: "/kling-ai-generate-video", description: "Write Kling AI / 可灵 video prompts and storyboards, prepare video settings including HDR for approval, and generate Kling 4.0 and Flash videos.", tokens: 182 },
    ],
    mcpServers: [
      {
        name: "kling-ai",
        url: "https://kling.ai/mcp/plugin",
        domain: "kling.ai",
        authBadge: "OAUTH",
        tokens: 610,
        tools: [
          { name: "list_models_and_credits", description: "Inspect available Kling AI image/video models, HDR capabilities, and current credit balance.", tokens: 145 },
          { name: "generate_image", description: "Generate or edit images with Kling Image 4.0 and Series Mode after confirming settings.", tokens: 165 },
          { name: "generate_video", description: "Generate Kling 4.0 and Kling 4.0 Flash videos (including 1080p HDR and reference frames).", tokens: 165 },
          { name: "get_task_status", description: "Poll a Kling AI generation ID and retrieve completed media links.", tokens: 135 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Kling AI",
      lead: "Create images and videos from chat with your Kling AI Global account. The plugin includes a connection to Kling's remote MCP server and three Skills for image generation, video generation, and managing subjects and tasks.",
      sections: [
        {
          heading: "Quick start",
          body: [
            "To install and connect the plugin via chat, paste this prompt:",
            "",
            "```text",
            "Help me install the Kling AI plugin. Run:",
            "",
            "agy plugin install https://github.com/klingai-dev/antigravity-plugin",
            "",
            "Confirm that the plugin is enabled and that its `kling-ai` MCP server uses https://kling.ai/mcp/plugin.",
            "Then guide me through signing in to my Kling AI Global account in the browser.",
            "",
            "After I authorize access, verify the connection with a read-only check of my available models and credit",
            "balance. Once the check succeeds, let me know I'm ready to create with Kling AI.",
            "```",
          ].join("\n"),
        },
        {
          heading: "1. Install the plugin",
          body: [
            "If you have the CLI (`agy`), run this in your terminal:",
            "",
            "```bash",
            "agy plugin install https://github.com/klingai-dev/antigravity-plugin",
            "```",
            "To review a local checkout, run `agy plugin install .` from the repository root, then run `agy plugin list` to check that Kling AI is enabled.",
          ].join("\n"),
        },
        {
          heading: "2. Sign in to Kling AI",
          body: [
            "Sign in to your [Kling AI Global](https://klingai.com) account in the browser and approve access.",
            "",
            "The plugin already configures `https://kling.ai/mcp/plugin`. OAuth handles sign-in without an API key. If you already connected Kling manually, keep just one Kling connection active.",
          ].join("\n"),
        },
        {
          heading: "3. Verify the connection and create something",
          body: [
            "Start a chat and try a read-only check first:",
            "",
            "> Use Kling AI to show my available models and credit balance. Don't generate anything.",
            "",
            "Once Kling AI returns your models and balance, try a generation prompt:",
            "",
            "> Prepare a five-second video of waves breaking against a rocky coast at sunrise with Kling 4.0. Show me the settings and wait for my approval before generating.",
            "",
            "Generation uses your Kling credits. Review the model, duration, resolution, and any credit estimate before approving. Kling returns a generation ID that you can use to check progress later.",
          ].join("\n"),
        },
        {
          heading: "Skills",
          body: [
            "- **Kling AI:** routing, subjects, motion library, uploads, credits, tasks, and account switching.",
            "- **Image generation:** prompt writing, image creation and reference editing, including Kling Image 4.0 Series Mode when available.",
            "- **Video generation:** prompts and storyboards, Kling 4.0 and Kling 4.0 Flash model selection, HDR, multimodal references, and motion control.",
          ].join("\n"),
        },
        {
          heading: "More prompts",
          body: [
            "- **Image** — \"Prepare a Kling Image 4.0 product photo of a ceramic mug on a wooden table in soft morning light. Show me the settings before generating.\"",
            "- **Reference video** — \"With Kling AI, use my attached photo as the opening frame for a five-second video. Keep the subject in frame as the camera moves closer and ask me to approve before generating.\"",
            "- **HDR video** — \"Prepare a five-second, 1080p HDR video with Kling 4.0. Neon signs reflect off a rain-soaked street as the camera slowly moves forward. Show me the settings before generating.\"",
            "- **Reusable subjects** — \"List my Kling Elements and show me the details of the one I select.\"",
            "- **Task status** — \"Check Kling generation ID `<generation-id>` and show me the result when it is ready.\"",
            "",
            "If you choose to prioritize speed or credit savings, ask for **Kling 4.0 Flash** when it is available for your task.",
          ].join("\n"),
        },
        {
          heading: "Data handling",
          body: "Prompts, generation settings, reference media, and selected Element IDs are sent to Kling. Local files are uploaded only when needed through Kling's upload flow. Generation and subject storage run on the remote service. Support: `support@kling.ai`.",
        },
        {
          heading: "Validation and reviewer testing",
          body: [
            "```bash",
            "npm test",
            "agy plugin validate --strict .",
            "```",
            "Checks the manifest, starter prompts, version agreement, bundled logo, `serverUrl` connection, three Skill identities, packaged links, and native MCP configuration.",
          ].join("\n"),
        },
        {
          heading: "Source and format",
          body: "Version `1.4.0` uses native remote MCP configuration (`https://kling.ai/mcp/plugin`). MIT license.",
        },
      ],
    },
  },
  mobbin: {
    version: "1.5.0",
    developer: "Mobbin",
    developerUrl: "https://mobbin.com",
    websiteUrl: "https://mobbin.com",
    repositoryUrl: "https://github.com/mobbin/mobbin-plugin",
    noOverviewDoc: true,
    prompts: [
      "Find home screen examples from banking apps and save them to a collection",
      "Compare how AI tools design their pricing sections",
      "Review my paywall screen against the ones I saved in collections",
    ],
    commands: [
      { command: "/best-practices", description: "Tells your agent what Mobbin can and can't do and how the Mobbin skills work together, so it picks the right workflow.", tokens: 168 },
      { command: "/plain-writing", description: "Makes every report a Mobbin skill writes read like a person wrote it, in plain interface terms.", tokens: 158 },
      { command: "/redesign-screen", description: "Redesign any screen from patterns real apps ship. Share a screenshot, your code or a design file, and the target goals.", tokens: 182 },
      { command: "/search", description: "Gets better results from every Mobbin search, so the references match what you're working on.", tokens: 166 },
    ],
    mcpServers: [
      {
        name: "mobbin",
        url: "https://api.mobbin.com/mcp",
        domain: "api.mobbin.com",
        authBadge: "OAUTH",
        tokens: 520,
        tools: [
          { name: "search_screens", description: "Search 600,000+ real iOS, Android, and Web UI screens by pattern or app.", tokens: 265 },
          { name: "get_flow", description: "Retrieve multi-step user flows and UX pattern annotations.", tokens: 255 },
        ],
      },
    ],
  },

  // ── Science ────────────────────────────────────────────────────────────────
  "science-overview": {
    version: "1.0.2",
    developer: "Google",
    noPrompts: true,
    commands: [
      { command: "/science-overview", description: "Science highlights and an overview of the main science plugins. Use when the user asks what scientific plugins and tools are available.", tokens: 174 },
    ],
    overviewDoc: {
      heading: "Science Overview",
      lead: "Science highlights, and an overview of the main science plugins.",
    },
  },
  "scientific-literature": {
    version: "1.1.0",
    developer: "Google",
    noOverviewDoc: true,
    prompts: [
      "Write a literature review on earthquake mechanics and show me the sources of the papers which evidence the content in this review.",
      "Query PubMed database for papers on using plants to clean heavy metals from soil.",
      "Find preprints from the past month on asteroid deflection and planetary defense.",
    ],
    commands: [
      { command: "/citation-check-viewer", description: "Interactive scientific citations diagnostics and reference auditing viewer. Renders bibliography metadata and verification results.", tokens: 172 },
      { command: "/citation-checker", description: "Audits scientific bibliographies and fact-checks attributed claims against cited papers. Extracts references and verifies DOIs and quotes.", tokens: 184 },
      { command: "/clinical-trials-database", description: "Query ClinicalTrials.gov via APIv2. Use when you want to search for trials by condition, drug, location, phase, or status.", tokens: 176 },
      { command: "/credentials", description: "Instructions for handling API keys and credentials safely, verifying their presence, and prompting the user to add missing keys.", tokens: 158 },
      { command: "/curated-dataset-viewer", description: "Displays curated scientific datasets as an interactive table with source evidence quotes, pipeline provenance, and export controls.", tokens: 174 },
      { command: "/dataset-curator", description: "Extracts structured data points, measurements, and annotations from scientific literature into strict JSON schemas.", tokens: 180 },
      { command: "/literature-search-arxiv", description: "Search for scientific papers, preprints, and publications on arXiv. Extract metadata, abstracts, and download PDFs.", tokens: 170 },
      { command: "/literature-search-biorxiv", description: "Browse and filter life sciences, biology, and medical preprints from bioRxiv and medRxiv.", tokens: 168 },
      { command: "/literature-search-europepmc", description: "Search Europe PMC for scientific literature and download open-access full texts and PDFs.", tokens: 172 },
      { command: "/literature-search-openalex", description: "Query the OpenAlex scholarly database for research papers, authors, institutions, topics, sources, and citation graphs.", tokens: 174 },
      { command: "/map-ncbi-taxonomy", description: "Use when you need to map a free text species name to a clear scientific term (NCBI taxonomy id).", tokens: 156 },
      { command: "/map-uberon", description: "Use when you need to map a free text anatomical location or cell type to a clear scientific term.", tokens: 156 },
      { command: "/openfda-database", description: "Query, search, and download data from the openFDA API for drugs, devices, foods, tobacco, cosmetics, and adverse events.", tokens: 174 },
      { command: "/paper-finder", description: "Use when downloading academic papers / literature (as pdfs, xmls, tex, txt, figures, or supplements).", tokens: 170 },
      { command: "/paper-processing", description: "Use when decomposing downloaded academic paper directories, PDFs, or supplementary files (.xlsx, .xml, figures).", tokens: 176 },
      { command: "/predictingthepast", description: "Ancient text restoration, attribution, dating, contextualization, and embedding via Aeneas (Latin) / Ithaca (Greek).", tokens: 172 },
      { command: "/pubmed-database", description: "Search PubMed for scientific literature, including published clinical trials. Fetch abstracts and full text links.", tokens: 178 },
      { command: "/uv", description: "Checks whether the uv Python package manager is installed and installs it if missing. Ensures uv is on PATH.", tokens: 154 },
      { command: "/workflow-skill-creator", description: "Distills a completed user workflow or interaction into a reusable agent skill.", tokens: 160 },
    ],
    mcpServers: [
      {
        name: "citations_viewer_mcp",
        url: "node sidecars/citations_viewer/dist/mcp_entry.cjs",
        domain: "local (stdio)",
        authBadge: "NONE",
        noSignInNeeded: true,
        tokens: 240,
        tools: [
          { name: "open_citations_viewer", description: "Open the interactive Citations Viewer sidecar to inspect reference verification and provenance.", tokens: 240 },
        ],
      },
      {
        name: "dataset_viewer",
        url: "node sidecars/curated_dataset_viewer/dist/mcp_entry.cjs",
        domain: "local (stdio)",
        authBadge: "NONE",
        noSignInNeeded: true,
        tokens: 240,
        tools: [
          { name: "open_dataset_viewer", description: "Open the Curated Dataset Viewer interactive table with source evidence quotes.", tokens: 240 },
        ],
      },
    ],
    uiPlugins: [
      { name: "Citations Viewer", description: "Citations diagnostics viewer for scientific reference auditing" },
      { name: "Curated Dataset Viewer", description: "Curated scientific data table viewer with provenance tracking" },
    ],
    apiKeys: [SCIENCE_API_KEY_NCBI, SCIENCE_API_KEY_OPENALEX, SCIENCE_API_KEY_OPENFDA],
  },
  "structural-biology": {
    version: "1.2.0",
    developer: "Google",
    noOverviewDoc: true,
    prompts: [
      "Fetch the AlphaFold structure of tardigrade Dsup (UniProt P0DOW4), open it in 3D, and explain what its confidence profile reveals about protecting DNA.",
      "Find the top 5 interaction partners of human CLOCK in STRING and explain how they work together to keep 24-hour time.",
      "Visualize the engineered plastic-eating enzyme FAST-PETase (PDB 7SH6) in 3D and annotate its active site and key thermostability mutations.",
    ],
    commands: [
      { command: "/alphafold-database-fetch-and-analyze", description: "Retrieve and analyze AlphaFold predicted structures for a protein, including pLDDT and PAE confidence profiles.", tokens: 186 },
      { command: "/alphafold-kinome", description: "Use when finding upstream Ser/Thr kinases for a phosphosite, profiling predicted pSer/pThr sites across the kinome.", tokens: 176 },
      { command: "/biomolecular-structure-viewer", description: "Interactive 3D biomolecular structure viewer via Mol*. Renders 3D molecular structures from PDB/mmCIF.", tokens: 180 },
      { command: "/credentials", description: "Instructions for handling API keys and credentials safely, verifying their presence, and prompting the user to add missing keys.", tokens: 158 },
      { command: "/foldseek-structural-search", description: "Performs 3D structural searches of proteins against various databases (PDB, AlphaFold, CATH, ESM Atlas).", tokens: 178 },
      { command: "/human-protein-atlas-database", description: "Use when you want to retrieve semi-quantitative protein expression and spatial localisation across human tissues.", tokens: 172 },
      { command: "/interpro-database", description: "Identify domains, families, and sites in proteins; find all proteins in a family or sharing a domain.", tokens: 174 },
      { command: "/ncbi-sequence-fetch", description: "Retrieve protein and nucleotide sequences from NCBI databases using E-utilities.", tokens: 168 },
      { command: "/pdb-database", description: "Use when you want to search for or download experimentally-determined 3D structures for biomolecules from RCSB PDB.", tokens: 178 },
      { command: "/protein-sequence-msa", description: "Performs multiple sequence alignment of proteins with EBI Clustal Omega.", tokens: 166 },
      { command: "/protein-sequence-similarity-search", description: "Searches for homologous protein sequences using MMseqs2 (fast, default) or BLAST.", tokens: 172 },
      { command: "/pymol", description: "Visualize, analyze, and render protein and molecular structures using PyMOL.", tokens: 174 },
      { command: "/reactome-database", description: "Query the Reactome database (Analysis and Content Services) for biological pathways and reactions.", tokens: 172 },
      { command: "/string-database", description: "Query the STRING database for protein-protein interactions (PPIs), functional enrichment, and homology.", tokens: 176 },
      { command: "/uniprot-database", description: "Access protein metadata, function, taxonomy, and sequences across UniProtKB, UniParc, and UniRef.", tokens: 178 },
      { command: "/uv", description: "Checks whether the uv Python package manager is installed and installs it if missing. Ensures uv is on PATH.", tokens: 154 },
      { command: "/workflow-skill-creator", description: "Distills a completed user workflow or interaction into a reusable agent skill.", tokens: 160 },
    ],
    mcpServers: [
      {
        name: "structure_viewer",
        url: "agy-node sidecars/biomolecular_structure_viewer/dist/mcp_entry.cjs",
        domain: "local (stdio)",
        authBadge: "NONE",
        noSignInNeeded: true,
        tokens: 260,
        tools: [
          { name: "open_structure_viewer", description: "Load and annotate PDB/mmCIF 3D biomolecular structures in Mol*.", tokens: 260 },
        ],
      },
    ],
    rules: [
      {
        name: "AGENTS.md",
        description: "Guides structural biology workflows across AlphaFold, PDB, UniProt, Foldseek, STRING, Reactome, and interactive 3D Mol* visualization.",
        tokens: 162,
      },
    ],
    uiPlugins: [
      { name: "Biomolecular Structure Viewer", description: "Interactive 3D biomolecular structure viewer via Mol*" },
    ],
    apiKeys: [SCIENCE_API_KEY_NCBI],
  },
  genomics: {
    version: "1.0.2",
    developer: "Google",
    noOverviewDoc: true,
    prompts: [
      "Rank rs1421085, rs9939609 and rs17817449 at the FTO obesity locus by AlphaGenome AVI score.",
      "Which tissues does rs1421085 affect gene expression in? Check GTEx eQTLs.",
      "Predict how chr11:5226929:C>T affects splicing using AlphaGenome Atlas AVI.",
    ],
    commands: [
      { command: "/alphagenome-atlas-website-links", description: "Constructs deep-links and URLs for the AlphaGenome Atlas website.", tokens: 164 },
      { command: "/alphagenome-single-variant-analysis", description: "Analyzes genetic variant effects on gene expression (RNA-seq), chromatin accessibility, and splicing.", tokens: 186 },
      { command: "/alphagenome-variant-impact-score", description: "Score, annotate, and analyze the functional impact of genetic variants using AlphaGenome AVI.", tokens: 184 },
      { command: "/clinvar-database", description: "Use when needing clinical significance, pathogenicity classifications (e.g., Pathogenic, Benign, VUS), and clinical assertions.", tokens: 176 },
      { command: "/credentials", description: "Instructions for handling API keys and credentials safely, verifying their presence, and prompting the user to add missing keys.", tokens: 158 },
      { command: "/dbsnp-database", description: "Use when you want to look up, map, and search for short genetic variants (SNPs, indels) in NCBI's dbSNP.", tokens: 170 },
      { command: "/embl-ebi-ols", description: "Query and search the EMBL-EBI Ontology Lookup Service (OLS) for biomedical ontology terms, definitions, and hierarchies.", tokens: 168 },
      { command: "/encode-ccres-database", description: "Query the ENCODE Registry of cis-Regulatory Elements (cCREs) via the SCREEN GraphQL API.", tokens: 172 },
      { command: "/ensembl-database", description: "Query the Ensembl database to resolve gene, transcript, and protein IDs and fetch genomic or protein sequences.", tokens: 178 },
      { command: "/gnomad-database", description: "Query the Genome Aggregation Database (gnomAD) when determining rarity or allele frequencies across populations.", tokens: 176 },
      { command: "/gtex-database", description: "Use when you want to retrieve quantitative RNA expression data and variant eQTL information from the GTEx Portal.", tokens: 178 },
      { command: "/jaspar-database", description: "Query the JASPAR database for Transcription Factor (TF) binding profiles and Position Frequency Matrices.", tokens: 170 },
      { command: "/opentargets-database", description: "Query Open Targets Platform for target-disease associations, drug target discovery, and tractability/safety data.", tokens: 180 },
      { command: "/quickgo-database", description: "Query the QuickGO and Evidence & Conclusion Ontology (ECO) REST API for Gene Ontology annotations.", tokens: 166 },
      { command: "/ucsc-conservation-and-tfbs", description: "Fetch Evolutionary Conservation scores (phyloP, phastCons) and Transcription Factor Binding Sites from UCSC.", tokens: 172 },
      { command: "/unibind-database", description: "Queries the UniBind database for experimentally validated transcription factor (TF) binding sites.", tokens: 168 },
      { command: "/uv", description: "Checks whether the uv Python package manager is installed and installs it if missing. Ensures uv is on PATH.", tokens: 154 },
      { command: "/workflow-skill-creator", description: "Distills a completed user workflow or interaction into a reusable agent skill.", tokens: 160 },
    ],
    apiKeys: [SCIENCE_API_KEY_NCBI],
  },
  chemistry: {
    version: "1.0.2",
    developer: "Google",
    noOverviewDoc: true,
    prompts: [
      "Launch an interactive viewer compare these 8 approved COX-1/COX-2 NSAIDs and analgesics: Aspirin, Ibuprofen, Naproxen, Celecoxib, Rofecoxib, Etoricoxib, Diclofenac, and Indomethacin.",
      "Show me the two-step mechanism for the synthesis of aspirin from salicylic acid and acetic anhydride.",
      "Can you show me the resonance structures of pyrrole?",
    ],
    commands: [
      { command: "/chembl-database", description: "Query the ChEMBL database for bioactive molecules, drug targets, bioactivity data, approved drugs, and chemical structures. Use when the user asks about compounds, targets, IC50/Ki values, drug mechanisms, or structure searches.", tokens: 178 },
      { command: "/cheminformatics-cofolding", description: "Co-folds protein-ligand, protein-DNA/RNA, and covalent inhibitor complexes.", tokens: 176 },
      { command: "/cheminformatics-core", description: "Computes RDKit physicochemical descriptors (MW, cLogP, TPSA, CNS MPO, SA score) and PAINS/Brenk filters.", tokens: 184 },
      { command: "/cheminformatics-doc2mol", description: "Extracts and curates validated chemical structures from patents, literature, and synthesis procedures.", tokens: 176 },
      { command: "/cheminformatics-ml", description: "Trains, benchmarks, and evaluates predictive SAR and QSAR/ADMET models for chemical series.", tokens: 180 },
      { command: "/cheminformatics-physics", description: "Simulates 3D molecular physics, conformer ensembles, and CADD workflows including pH-dependent ligand states.", tokens: 178 },
      { command: "/cheminformatics-reactions", description: "Proposes and models organic reactions, retrosynthesis, multi-step synthesis routes, and intramolecular mechanisms.", tokens: 182 },
      { command: "/credentials", description: "Instructions for handling API keys and credentials safely, verifying their presence, and prompting the user to add missing keys.", tokens: 158 },
      { command: "/literature-search-openalex", description: "Query the OpenAlex scholarly database for research papers, authors, institutions, topics, sources, and citations.", tokens: 174 },
      { command: "/pubchem-database", description: "Query PubChem, search by name/CID/SMILES, retrieve properties, and run similarity/substructure searches.", tokens: 178 },
      { command: "/pubmed-database", description: "Search PubMed for scientific literature, including published clinical trials. Fetch abstracts and full text links.", tokens: 178 },
      { command: "/rdkit-general", description: "Generates 2D chemical structure depictions (PNG/SVG), interactive HTML compound grids, and standalone chemistry viewers.", tokens: 182 },
      { command: "/uv", description: "Checks whether the uv Python package manager is installed and installs it if missing. Ensures uv is on PATH.", tokens: 154 },
      { command: "/workflow-skill-creator", description: "Distills a completed user workflow or interaction into a reusable agent skill.", tokens: 160 },
    ],
    apiKeys: [SCIENCE_API_KEY_NCBI, SCIENCE_API_KEY_OPENALEX],
  },
  "mass-spectrometry": {
    version: "1.0.2",
    developer: "Google",
    prompts: [
      "Analyze the Q-TOF tandem mass spectrum in spectrum.json (precursor m/z 395.1387, [M-H]-) end-to-end and summarize the chemical evidence for the top candidate.",
      "Predict the top candidate molecular formulas and fragment-peak formulas for the Q-TOF MS2 spectrum in spectrum.json (precursor m/z 395.1387, [M-H]-) using SIRIUS.",
      "Search the GNPS reference libraries for experimental MS2 matches (including mass-shifted analogs) to spectrum.json (precursor m/z 395.1387, [M-H]-) within a 0.01 Da tolerance.",
    ],
    commands: [
      { command: "/adduct-mass", description: "Converts between the observed precursor m/z of an MS2 ion and the neutral monoisotopic mass across 49 ESI adducts.", tokens: 172 },
      { command: "/credentials", description: "Instructions for handling API keys and credentials safely, verifying their presence, and prompting the user to add missing keys.", tokens: 158 },
      { command: "/gnps-spectral-search", description: "Searches the public GNPS reference libraries via GNPS2 fastMASST for experimental MS2 matches and mass-shifted analogs.", tokens: 180 },
      { command: "/magma", description: "Annotates the MS2 fragment peaks of one candidate structure (SMILES) with in-silico substructures from MAGMa.", tokens: 174 },
      { command: "/metfrag", description: "Ranks candidate molecular structures for an MS2 fragment spectrum by in-silico fragmentation using MetFrag.", tokens: 176 },
      { command: "/mona-spectral-search", description: "Searches the MassBank of North America (MoNA) library for reference MS2 spectra and ranks by bipartite cosine similarity.", tokens: 178 },
      { command: "/neutral-loss-lookup", description: "Matches m/z differences in a tandem mass spectrum against a curated list of characteristic closed-shell neutral losses.", tokens: 170 },
      { command: "/rdkit-smiles-validation", description: "Validates a SMILES structure with RDKit and reports canonical SMILES, molecular formula, monoisotopic mass, and RDBE.", tokens: 172 },
      { command: "/sirius", description: "Ranks candidate molecular formulas for singly charged MS2 precursor ions and annotates fragment peaks with SIRIUS.", tokens: 182 },
      { command: "/spectral-coverage", description: "Computes how much of a measured MS2 spectrum (by peak count and summed intensity) is explained by a candidate.", tokens: 168 },
      { command: "/spectrum-preprocessing", description: "Preprocesses (cleans and validates) a measured MS2 fragment peak list using matchms.", tokens: 172 },
      { command: "/uv", description: "Checks whether the uv Python package manager is installed and installs it if missing. Ensures uv is on PATH.", tokens: 154 },
      { command: "/workflow-skill-creator", description: "Distills a completed user workflow or interaction into a reusable agent skill.", tokens: 160 },
    ],
    overviewDoc: {
      heading: "Mass Spectrometry",
      lead: "Agent skills for MS2 tandem mass spectrometry structure elucidation, covering spectrum preprocessing, ESI adduct mass/charge conversion, neutral-loss screening, SMILES validation, spectral library search, formula identification and fragmentation trees, in-silico fragmentation, and spectral coverage evaluation.\n\nThis plugin empowers scientists to run end-to-end spectral interpretation through agentic workflows. It lets researchers call software and public scientific infrastructure developed by the analytical chemistry and cheminformatics communities. Researchers can run individual skills or chain them from a raw MS2 spectrum to ranked candidate structures and an auditable fragmentation summary.",
      sections: [
        {
          heading: "Skills",
          body: [
            "- `spectrum-preprocessing`: Clean and validate an MS2 fragment peak list using matchms (m/z windowing, noise cut-offs, peak-count caps, precursor-region removal, and duplicate m/z merging).",
            "- `adduct-mass`: Convert between observed precursor m/z and neutral monoisotopic mass across 49 catalogued electrospray ionization (ESI) adducts, including multimers and multiply charged ions.",
            "- `gnps-spectral-search`: Query public GNPS reference libraries via GNPS2 fastMASST for direct and mass-shifted analog MS2 matches, annotated with compound names, formulas, and structures.",
            "- `mona-spectral-search`: Retrieve experimental and flagged in-silico MassBank of North America (MoNA) MS2 spectra within a precursor m/z, adduct, and polarity window and rank matches locally by exact bipartite cosine similarity.",
            "- `sirius`: Rank candidate molecular formulas for singly charged MS2 precursor ions and annotate fragment peaks via SIRIUS 6.2.2 fragmentation trees, de novo or for a known formula.",
            "- `neutral-loss-lookup`: Screen precursor-to-fragment and fragment-to-fragment m/z differences against a curated subset of the MS2Analyzer literature table of characteristic closed-shell neutral losses.",
            "- `metfrag`: Retrieve candidate structures by neutral mass or formula from PubChem (or take a custom SMILES list) and rank them by MetFrag 2.6.11 bond-disconnection FragmenterScore.",
            "- `magma`: Annotate MS2 fragment peaks of a candidate SMILES structure with substructures generated by MAGMa 1.3 bond cleavages and hydrogen rearrangements.",
            "- `spectral-coverage`: Compute the fraction of observed MS2 peaks, by peak count and summed intensity, accounted for by a candidate's explained fragment list.",
            "- `rdkit-smiles-validation`: Validate a SMILES structure with RDKit and report canonical isomeric SMILES, molecular formula, monoisotopic mass, ring and multiple-bond counts, and RDBE.",
          ].join("\n"),
        },
        {
          heading: "Prerequisites",
          body: [
            "- **uv (Python package manager):** Manages isolated Python environments for all helper scripts. On first use, the agent will prompt for approval to install `uv` if it is not already on your `PATH`.",
            "- **Java 21+:** `java` on `PATH` is required by `metfrag`. The SIRIUS Linux x64 build used by `sirius` bundles its own Java 21 runtime.",
            "- **External tools (`sirius`, `metfrag`, `magma`):** Point skills to an existing local directory via `--binary_install_directory`, or allow first-run setup (`--auto_setup yes`) to download pinned distributions from GitHub (SIRIUS 6.2.2, MetFrag 2.6.11 JAR, and MAGMa 1.3).",
          ].join("\n"),
        },
        {
          heading: "Usage",
          body: [
            "Provide an MS2 peak-list JSON file (`.json`, with `\"ms_level\": 2`) or paste a peak list, and state the reported precursor m/z, adduct, and polarity in your prompt. Skills do not guess missing MS levels, precursor m/z values, or ESI adducts; if required metadata is absent from both the file and prompt, the agent asks you to confirm before running. Every step writes structured JSON outputs into your workspace so results can be inspected or re-run.",
            "",
            "- \"Convert an observed [M-H]- precursor at m/z 395.1387 to its neutral monoisotopic mass and theoretical [M+Cl]- precursor m/z, and validate whether a candidate SMILES matches within 5 ppm.\"",
            "- \"Clean the MS2 spectrum in spectrum.json (precursor m/z 395.1387): remove peaks above the precursor m/z, merge duplicate m/z values, and filter out baseline noise below 1% relative intensity.\"",
            "- \"Compare the top two ranked isomer candidates side by side: compute their spectral coverage by peak count and summed intensity, screen neutral losses, and explain which bond cleavages distinguish them.\"",
          ].join("\n"),
        },
        {
          heading: "Data Handling and External Online Services",
          body: [
            "All helper scripts execute locally on the user's workstation. Three skills query live external online databases and web APIs directly from the user's machine: `gnps-spectral-search` queries UC San Diego's GNPS2 / fastMASST services (`https://api.fasst.gnps2.org`, `https://external.gnps2.org`), `mona-spectral-search` queries UC Davis's MassBank of North America (MoNA) REST API (`https://mona.fiehnlab.ucdavis.edu`), and `metfrag` (`database-search` mode) queries NCBI PubChem PUG-REST and Entrez E-utilities (`https://pubchem.ncbi.nlm.nih.gov`, `https://eutils.ncbi.nlm.nih.gov`).",
            "",
            "All other skills (`spectrum-preprocessing`, `adduct-mass`, `neutral-loss-lookup`, `rdkit-smiles-validation`, `spectral-coverage`, `sirius`, `magma`, and `metfrag score-smiles`) process spectra and structures locally without transmitting user data to external services.",
          ].join("\n"),
        },
        {
          heading: "Community Acknowledgements",
          body: "These skills rely on decades of open-source software and public scientific infrastructure developed by the analytical chemistry and cheminformatics communities, including [matchms](https://github.com/matchms/matchms), [SIRIUS](https://boecker-lab.github.io/docs.sirius.github.io/), [MAGMa](https://github.com/NLeSC/MAGMa), [MetFrag](https://ipb-halle.github.io/MetFrag/), [RDKit](https://www.rdkit.org), [GNPS / GNPS2](https://gnps2.org), [MoNA](https://mona.fiehnlab.ucdavis.edu), and [PubChem](https://pubchem.ncbi.nlm.nih.gov).",
        },
        {
          heading: "Terms of Use and Licensing",
          body: "Users are responsible for complying with the terms of use and rate limits of any external services queried by these skills, and with the licenses and terms that apply to any data or other materials retrieved (including per-record licenses on MoNA and GNPS).",
        },
        {
          heading: "Licensing & Disclaimer",
          body: "Copyright 2026 Google LLC. Software licensed under Apache License 2.0 (`https://www.apache.org/licenses/LICENSE-2.0`); other materials licensed under CC-BY 4.0 (`https://creativecommons.org/licenses/by/4.0/legalcode`). Distributed on an \"AS IS\" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND.",
        },
      ],
    },
  },

  // ── Productivity & Project Management ──────────────────────────────────────
  "atlassian-teamwork": {
    version: "1.2.1",
    developer: "Atlassian",
    websiteUrl: "https://developer.atlassian.com",
    prompts: [
      "Find Jira tickets assigned to me in the current sprint and group by priority",
      "Summarize the architecture ADR in Confluence linked to PROJ-412",
      "Inspect open Bitbucket pull requests waiting on my review",
    ],
    overviewDoc: {
      heading: "Atlassian Teamwork Graph CLI",
      lead: "Query Jira issues, Confluence pages, and Bitbucket pull requests through [Atlassian](https://developer.atlassian.com)'s agent-first Teamwork Graph CLI.",
      skillsTable: [
        { skill: "atlassian", description: "Search across Jira, Confluence, and Bitbucket, update ticket statuses, and link commits to specs." },
      ],
      prerequisites: [
        "1. Install and authenticate the Atlassian CLI with your Jira/Confluence site.",
      ].join("\n"),
      resources: [{ label: "Atlassian Developer Portal", url: "https://developer.atlassian.com", kind: "link" }],
    },
  },
  clickup: {
    version: "1.1.0",
    developer: "ClickUp",
    websiteUrl: "https://developer.clickup.com",
    prompts: [
      "List overdue ClickUp tasks in the Launch Sprint folder",
      "Create subtasks for our release checklist and assign owners",
      "Log 2 hours of implementation time against task CU-849",
    ],
    mcpServers: [
      {
        name: "clickup",
        url: "https://mcp.clickup.com/mcp",
        domain: "mcp.clickup.com",
        authBadge: "OAUTH",
        tokens: 580,
        tools: [
          { name: "search_tasks", description: "Search ClickUp tasks across spaces, folders, and lists.", tokens: 195 },
          { name: "create_task", description: "Create or update ClickUp tasks with assignees and due dates.", tokens: 205 },
          { name: "log_time", description: "Record time tracking entries on ClickUp tasks.", tokens: 180 },
        ],
      },
    ],
    overviewDoc: {
      heading: "ClickUp",
      lead: "Manage spaces, lists, tasks, and time tracking directly in your [ClickUp](https://clickup.com) workspace.",
      skillsTable: [
        { skill: "clickup", description: "Triage sprint tasks, create subtasks from PRs, and keep workspace status updated." },
      ],
      mcpServerSummary:
        "- `clickup` (`https://mcp.clickup.com/mcp`): Exposes `search_tasks`, `create_task`, and `log_time`.",
      resources: [{ label: "ClickUp API Docs", url: "https://developer.clickup.com", kind: "link" }],
    },
  },
  linear: {
    version: "1.5.0",
    developer: "Linear",
    websiteUrl: "https://linear.app/docs/mcp",
    prompts: [
      "List high-priority issues in the active Linear cycle assigned to me",
      "Create a bug issue in Linear with repro steps from this stack trace",
      "Summarize project progress and blockers across Linear milestones",
    ],
    mcpServers: [
      {
        name: "linear",
        url: "https://mcp.linear.app/mcp",
        domain: "mcp.linear.app",
        authBadge: "OAUTH",
        tokens: 760,
        tools: [
          { name: "list_issues", description: "Filter and search Linear issues by team, assignee, cycle, or state.", tokens: 205 },
          { name: "get_issue", description: "Read full issue description, comments, sub-issues, and branch links.", tokens: 185 },
          { name: "create_issue", description: "Create a new Linear issue with priority, labels, and project.", tokens: 195 },
          { name: "update_issue", description: "Update issue state, assignee, cycle, or comment thread.", tokens: 175 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Linear",
      lead: "Inspect cycles, triage issues, update statuses, and draft specs directly through the official [Linear MCP server](https://linear.app/docs/mcp).",
      skillsTable: [
        { skill: "linear", description: "Query Linear issues, projects, cycles, and comments and keep tickets synced with your code changes." },
      ],
      mcpServerSummary:
        "- `linear` (`https://mcp.linear.app/mcp`): Provides `list_issues`, `get_issue`, `create_issue`, and `update_issue`.",
      prerequisites: [
        "1. Click **Add** to connect your Linear workspace via OAuth.",
      ].join("\n"),
      resources: [{ label: "Linear MCP Documentation", url: "https://linear.app/docs/mcp", kind: "link" }],
    },
  },
  notion: {
    version: "1.4.0",
    developer: "Notion",
    websiteUrl: "https://developers.notion.com/docs/mcp",
    prompts: [
      "Search Notion for our API authentication RFC and summarize key decisions",
      "Create a release retrospective page in the Engineering Wiki database",
      "Update the launch readiness checklist table with completed items",
    ],
    mcpServers: [
      {
        name: "notion",
        url: "https://mcp.notion.com/mcp",
        domain: "mcp.notion.com",
        authBadge: "OAUTH",
        tokens: 710,
        tools: [
          { name: "notion-search", description: "Semantic and keyword search across Notion pages and databases.", tokens: 235 },
          { name: "notion-fetch", description: "Read structured Markdown content and database properties from a page.", tokens: 235 },
          { name: "notion-create-pages", description: "Create or append structured pages inside a Notion workspace.", tokens: 240 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Notion",
      lead: "Search specs, read databases, and publish structured engineering docs directly in [Notion](https://developers.notion.com/docs/mcp).",
      skillsTable: [
        { skill: "notion", description: "Search workspace knowledge, read RFCs and wikis, and draft or update database entries." },
      ],
      mcpServerSummary:
        "- `notion` (`https://mcp.notion.com/mcp`): Provides `notion-search`, `notion-fetch`, and `notion-create-pages`.",
      prerequisites: [
        "1. Click **Add** to sign in with Notion OAuth and grant page access.",
      ].join("\n"),
      resources: [{ label: "Notion MCP Docs", url: "https://developers.notion.com/docs/mcp", kind: "link" }],
    },
  },
  slack: {
    version: "1.3.0",
    developer: "Slack",
    websiteUrl: "https://api.slack.com",
    prompts: [
      "Summarize the last 24 hours of incident discussion in #eng-alerts",
      "Find where the team decided the API rate-limit threshold in Slack",
      "Draft a release announcement message for #shipped",
    ],
    mcpServers: [
      {
        name: "slack",
        url: "https://mcp.slack.com/mcp",
        domain: "mcp.slack.com",
        authBadge: "OAUTH",
        tokens: 680,
        tools: [
          { name: "search_messages", description: "Search Slack channels and threads by query, author, or date.", tokens: 230 },
          { name: "read_thread", description: "Fetch full replies in a Slack conversation thread.", tokens: 220 },
          { name: "post_message", description: "Post a formatted message or thread reply to a Slack channel.", tokens: 230 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Slack",
      lead: "Search channels, read engineering threads, and draft team updates via [Slack](https://api.slack.com) MCP.",
      skillsTable: [
        { skill: "slack", description: "Pull context from team channels, summarize incident threads, and compose concise release updates." },
      ],
      mcpServerSummary:
        "- `slack` (`https://mcp.slack.com/mcp`): Exposes `search_messages`, `read_thread`, and `post_message`.",
      prerequisites: [
        "1. Slack MCP requires a Slack App Client ID — clicking **Add** opens the MCP configuration dialog pre-filled with Slack's endpoint.",
      ].join("\n"),
      resources: [{ label: "Slack API Documentation", url: "https://api.slack.com", kind: "link" }],
    },
  },
  docusign: {
    version: "1.0.4",
    developer: "Docusign",
    websiteUrl: "https://developers.docusign.com",
    prompts: [
      "Check which NDA envelopes are still awaiting signature this week",
      "Prepare a new vendor MSA envelope from our standard template",
      "Download the completed signature certificate for envelope DS-204",
    ],
    mcpServers: [
      {
        name: "docusign",
        url: "https://mcp.docusign.com/mcp",
        domain: "mcp.docusign.com",
        authBadge: "OAUTH",
        tokens: 520,
        tools: [
          { name: "list_envelopes", description: "List and filter Docusign envelopes by status and date.", tokens: 260 },
          { name: "create_envelope_draft", description: "Create a draft e-signature envelope from a template.", tokens: 260 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Docusign",
      lead: "Track signature status, inspect templates, and prepare draft agreements with [Docusign](https://developers.docusign.com).",
      skillsTable: [
        { skill: "docusign", description: "Monitor pending envelopes, prepare drafts from templates, and audit completed agreements." },
      ],
      mcpServerSummary: "- `docusign` (`https://mcp.docusign.com/mcp`): Exposes `list_envelopes` and `create_envelope_draft`.",
      resources: [{ label: "Docusign Developer Center", url: "https://developers.docusign.com", kind: "link" }],
    },
  },
  dropbox: {
    version: "1.0.5",
    developer: "Dropbox",
    websiteUrl: "https://www.dropbox.com/developers",
    prompts: [
      "Search my Dropbox for the latest product photography assets",
      "List recent revisions of the Q4 investor deck",
      "Organize exported PDFs into the Client Deliverables folder",
    ],
    mcpServers: [
      {
        name: "dropbox",
        url: "https://mcp.dropbox.com/mcp",
        domain: "mcp.dropbox.com",
        authBadge: "OAUTH",
        tokens: 490,
        tools: [
          { name: "search_files", description: "Search Dropbox files and folders by name or content.", tokens: 245 },
          { name: "get_file_metadata", description: "Read file metadata, versions, and shared links.", tokens: 245 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Dropbox",
      lead: "Find, inspect, and organize files stored in your [Dropbox](https://www.dropbox.com/developers) workspace.",
      skillsTable: [
        { skill: "dropbox", description: "Search files, inspect folder hierarchies, and check shared asset versions." },
      ],
      mcpServerSummary: "- `dropbox` (`https://mcp.dropbox.com/mcp`): Exposes `search_files` and `get_file_metadata`.",
      resources: [{ label: "Dropbox Developers", url: "https://www.dropbox.com/developers", kind: "link" }],
    },
  },
  zapier: {
    version: "1.2.0",
    developer: "Zapier",
    websiteUrl: "https://zapier.com/mcp",
    prompts: [
      "Trigger my release-notification Zap with the latest GitHub tag",
      "Inspect available Zapier MCP actions enabled for this workspace",
      "Sync new customer sign-ups into our CRM and Slack alert channel",
    ],
    mcpServers: [
      {
        name: "zapier",
        url: "https://mcp.zapier.com/api/mcp/mcp",
        domain: "mcp.zapier.com",
        authBadge: "OAUTH",
        tokens: 560,
        tools: [
          { name: "list_zap_actions", description: "List enabled Zapier actions connected to your account.", tokens: 260 },
          { name: "execute_zap_action", description: "Run an authorized Zapier workflow action across 10,000+ apps.", tokens: 300 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Zapier",
      lead: "Connect your coding agent to 10,000+ SaaS apps and custom automations through [Zapier MCP](https://zapier.com/mcp).",
      skillsTable: [
        { skill: "zapier", description: "Discover enabled Zap actions and trigger cross-app automations safely." },
      ],
      mcpServerSummary: "- `zapier` (`https://mcp.zapier.com/api/mcp/mcp`): Exposes `list_zap_actions` and `execute_zap_action`.",
      resources: [{ label: "Zapier MCP", url: "https://zapier.com/mcp", kind: "link" }],
    },
  },

  // ── Cloud Hosting & Deployment ─────────────────────────────────────────────
  cloudflare: {
    version: "1.4.0",
    developer: "Cloudflare",
    websiteUrl: "https://developers.cloudflare.com/agents/model-context-protocol",
    repositoryUrl: "https://github.com/cloudflare/mcp-server-cloudflare",
    prompts: [
      "Scaffold a Cloudflare Worker with D1 and R2 bindings in wrangler.jsonc",
      "Inspect recent Worker invocation errors and tail live logs",
      "Query our D1 database schema and generate the next SQL migration",
    ],
    mcpServers: [
      {
        name: "cloudflare",
        url: "https://docs.mcp.cloudflare.com/mcp",
        domain: "docs.mcp.cloudflare.com",
        authBadge: "OAUTH",
        tokens: 740,
        tools: [
          { name: "search_cloudflare_documentation", description: "Search Cloudflare Workers, R2, D1, KV, and Agents docs.", tokens: 245 },
          { name: "workers_list", description: "List deployed Workers, routes, and recent deployments.", tokens: 245 },
          { name: "d1_query", description: "Inspect and query Cloudflare D1 databases.", tokens: 250 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Cloudflare",
      lead: "Build, deploy, and debug edge apps on [Cloudflare](https://developers.cloudflare.com) Workers, KV, R2, D1, Durable Objects, and Workers AI.",
      skillsTable: [
        { skill: "cloudflare", description: "Author `wrangler.jsonc` configs, edge APIs, Durable Objects, and D1/R2 storage integrations." },
      ],
      mcpServerSummary:
        "- `cloudflare` (`https://docs.mcp.cloudflare.com/mcp`): Exposes `search_cloudflare_documentation`, `workers_list`, and `d1_query`.",
      resources: [
        { label: "Cloudflare Developers", url: "https://developers.cloudflare.com", kind: "link" },
        { label: "GitHub Repository (cloudflare/mcp-server-cloudflare)", url: "https://github.com/cloudflare/mcp-server-cloudflare", kind: "github" },
      ],
    },
  },
  netlify: {
    version: "1.2.3",
    developer: "Netlify",
    websiteUrl: "https://docs.netlify.com",
    repositoryUrl: "https://github.com/netlify/netlify-mcp",
    prompts: [
      "Add a Netlify Edge Function for geo-based routing and A/B headers",
      "Check why the latest Netlify deploy preview failed to build",
      "Configure Netlify Blobs and scheduled functions for our app",
    ],
    mcpServers: [
      {
        name: "netlify",
        url: "npx -y @netlify/mcp",
        domain: "api.netlify.com",
        authBadge: "OAUTH",
        tokens: 610,
        tools: [
          { name: "get_site_deploys", description: "Inspect recent Netlify deploys, preview URLs, and build logs.", tokens: 305 },
          { name: "manage_env_vars", description: "Read and configure Netlify environment variables by context.", tokens: 305 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Netlify",
      lead: "Deploy modern web apps, serverless functions, Edge Functions, and Blobs with [Netlify](https://docs.netlify.com).",
      skillsTable: [
        { skill: "netlify", description: "Configure `netlify.toml`, Edge Functions, image CDN, deploy previews, and environment contexts." },
      ],
      mcpServerSummary: "- `netlify` (`npx -y @netlify/mcp`): Provides `get_site_deploys` and `manage_env_vars`.",
      resources: [
        { label: "Netlify Docs", url: "https://docs.netlify.com", kind: "link" },
        { label: "GitHub Repository (netlify/netlify-mcp)", url: "https://github.com/netlify/netlify-mcp", kind: "github" },
      ],
    },
  },
  vercel: {
    version: "1.5.0",
    developer: "Vercel",
    websiteUrl: "https://vercel.com/docs/mcp/vercel-mcp",
    prompts: [
      "Inspect the failed Vercel preview deployment and read the build logs",
      "List environment variables configured for production vs preview",
      "Check runtime function logs for 500 errors in the last hour",
    ],
    mcpServers: [
      {
        name: "vercel",
        url: "https://mcp.vercel.com",
        domain: "mcp.vercel.com",
        authBadge: "OAUTH",
        tokens: 730,
        tools: [
          { name: "list_deployments", description: "List recent Vercel deployments, commit SHAs, and preview URLs.", tokens: 240 },
          { name: "get_deployment_build_logs", description: "Stream build output and errors for a Vercel deployment.", tokens: 255 },
          { name: "search_vercel_documentation", description: "Search official Next.js, AI SDK, and Vercel platform docs.", tokens: 235 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Vercel",
      lead: "Inspect deployments, diagnose build and runtime logs, and manage projects with [Vercel MCP](https://vercel.com/docs/mcp/vercel-mcp).",
      skillsTable: [
        { skill: "vercel", description: "Triage preview deployments, configure Edge/Serverless functions, and look up Vercel & AI SDK docs." },
      ],
      mcpServerSummary:
        "- `vercel` (`https://mcp.vercel.com`): Exposes `list_deployments`, `get_deployment_build_logs`, and `search_vercel_documentation`.",
      prerequisites: [
        "1. Click **Add** to connect your Vercel account via OAuth.",
      ].join("\n"),
      resources: [{ label: "Vercel MCP Documentation", url: "https://vercel.com/docs/mcp/vercel-mcp", kind: "link" }],
    },
  },
  railway: {
    version: "1.1.0",
    developer: "Railway",
    websiteUrl: "https://docs.railway.com",
    prompts: [
      "Deploy this backend service to Railway with a linked Postgres database",
      "Inspect recent Railway deployment crash logs and restart policy",
      "Configure private networking between our API and Redis services",
    ],
    overviewDoc: {
      heading: "Railway",
      lead: "Provision, deploy, and troubleshoot full-stack services, workers, and managed databases on [Railway](https://docs.railway.com).",
      skillsTable: [
        { skill: "railway", description: "Configure `railway.toml`, service variables, private networking, and CLI deployments." },
      ],
      prerequisites: [
        "1. Install the Railway CLI (`npm i -g @railway/cli`) and run `railway login`.",
      ].join("\n"),
      resources: [{ label: "Railway Documentation", url: "https://docs.railway.com", kind: "link" }],
    },
  },
  spacefast: {
    version: "1.4.0",
    developer: "Spacefast",
    websiteUrl: "https://spacefast.app",
    prompts: [
      "Build and publish a product launch landing page to Spacefast",
      "Apply our saved team design system tokens and verify visual polish",
      "Connect a custom domain and verify DNS + HTTPS status",
    ],
    commands: [
      { command: "/spacefast", description: "Publish an existing website, app, report, or artifact to Spacefast and verify its live link.", tokens: 184 },
      { command: "/build-website", description: "Create and publish a new Spacefast website, portfolio, report, or dashboard from a brief.", tokens: 192 },
      { command: "/edit-space", description: "Update content, styles, layout, or source files of an existing Spacefast Space.", tokens: 176 },
      { command: "/share-space", description: "Manage Space visibility, private invites, and share links.", tokens: 158 },
      { command: "/custom-domain", description: "Connect a custom domain to a Space and verify DNS and HTTPS.", tokens: 168 },
    ],
    mcpServers: [
      {
        name: "spacefast",
        url: "https://mcp.spacefast.app/mcp",
        domain: "mcp.spacefast.app",
        authBadge: "OAUTH",
        tokens: 460,
        tools: [
          { name: "publish", description: "Build and publish static or web app bundles to a live Spacefast URL.", tokens: 460 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Spacefast",
      lead: "Turn ideas, reports, dashboards, and web apps into live hosted Spaces with built-in team design systems and instant publishing on [Spacefast](https://spacefast.app).",
      skillsTable: [
        { skill: "spacefast", description: "Publish artifacts, verify live URLs, and manage team memories and skills." },
        { skill: "build-website", description: "Design, build, and publish new landing pages, dashboards, and interactive reports." },
        { skill: "edit-space", description: "Apply copy, layout, and visual review edits to an existing Space." },
        { skill: "share-space", description: "Control public/private access, invitations, and share links." },
        { skill: "custom-domain", description: "Attach custom domains and validate DNS and TLS certificates." },
      ],
      mcpServerSummary: "- `spacefast` (`https://mcp.spacefast.app/mcp`): Provides the `publish` MCP tool for instant live deployment.",
      resources: [{ label: "Spacefast", url: "https://spacefast.app", kind: "link" }],
    },
  },
  wix: {
    version: "1.1.0",
    developer: "Wix",
    websiteUrl: "https://dev.wix.com",
    prompts: [
      "Create a headless Wix CMS collection for blog posts and authors",
      "Generate typed API queries for Wix Stores product catalog items",
      "Inspect site pages and SEO metadata on our Wix project",
    ],
    mcpServers: [
      {
        name: "wix",
        url: "https://mcp.wix.com/mcp",
        domain: "mcp.wix.com",
        authBadge: "OAUTH",
        tokens: 540,
        tools: [
          { name: "search_wix_docs", description: "Search Wix Studio, Velo, and Headless SDK documentation.", tokens: 270 },
          { name: "manage_cms_collections", description: "Inspect and update Wix CMS data collections.", tokens: 270 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Wix",
      lead: "Build headless sites, Wix Studio apps, and CMS workflows using the official [Wix](https://dev.wix.com) MCP server.",
      skillsTable: [
        { skill: "wix", description: "Headless CMS queries, Wix SDK integration, and Wix Studio app authoring." },
      ],
      mcpServerSummary: "- `wix` (`https://mcp.wix.com/mcp`): Provides `search_wix_docs` and `manage_cms_collections`.",
      resources: [{ label: "Wix Developers", url: "https://dev.wix.com", kind: "link" }],
    },
  },
  render: {
    version: "1.0.6",
    developer: "Render",
    websiteUrl: "https://render.com/docs/mcp-server",
    prompts: [
      "Inspect recent Render service deploys and stream error logs",
      "Check Postgres disk usage and connection counts on Render",
      "Create a render.yaml blueprint for our API, worker, and cron job",
    ],
    mcpServers: [
      {
        name: "render",
        url: "https://mcp.render.com/mcp",
        domain: "mcp.render.com",
        authBadge: "BEARER",
        tokens: 590,
        tools: [
          { name: "list_services", description: "List Render web services, workers, cron jobs, and datastores.", tokens: 195 },
          { name: "list_logs", description: "Query recent runtime and deploy logs for a Render service.", tokens: 205 },
          { name: "get_metrics", description: "Inspect CPU, memory, and HTTP latency metrics.", tokens: 190 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Render",
      lead: "Monitor services, inspect deploy logs, and manage `render.yaml` blueprints via [Render MCP](https://render.com/docs/mcp-server).",
      skillsTable: [
        { skill: "render", description: "Operate Render web services, background workers, cron jobs, and managed Postgres." },
      ],
      mcpServerSummary: "- `render` (`https://mcp.render.com/mcp`): Exposes `list_services`, `list_logs`, and `get_metrics`.",
      resources: [{ label: "Render MCP Docs", url: "https://render.com/docs/mcp-server", kind: "link" }],
    },
  },

  // ── Developer Tools ────────────────────────────────────────────────────────
  github: {
    version: "1.8.0",
    developer: "GitHub",
    websiteUrl: "https://github.com/github/github-mcp-server",
    repositoryUrl: "https://github.com/github/github-mcp-server",
    prompts: [
      "Summarize open pull requests and failing CI checks on this repo",
      "Inspect review comments on PR #142 and propose fixes",
      "Triage new issues labeled `bug` from the past 7 days",
    ],
    mcpServers: [
      {
        name: "github",
        url: "https://api.githubcopilot.com/mcp/",
        domain: "api.githubcopilot.com",
        authBadge: "BEARER",
        tokens: 860,
        tools: [
          { name: "list_pull_requests", description: "List and filter pull requests across repositories.", tokens: 210 },
          { name: "get_pull_request_diff", description: "Inspect PR diffs, review threads, and check runs.", tokens: 225 },
          { name: "list_issues", description: "Search issues and milestones with GitHub query filters.", tokens: 210 },
          { name: "create_issue", description: "Open new GitHub issues with labels and assignees.", tokens: 215 },
        ],
      },
    ],
    overviewDoc: {
      heading: "GitHub",
      lead: "Interact with repositories, issues, pull requests, and GitHub Actions workflows via the official [GitHub MCP Server](https://github.com/github/github-mcp-server).",
      skillsTable: [
        { skill: "github", description: "Review pull requests, triage issues, inspect CI check runs, and search code across repositories." },
      ],
      mcpServerSummary:
        "- `github` (`https://api.githubcopilot.com/mcp/`): Provides `list_pull_requests`, `get_pull_request_diff`, `list_issues`, and `create_issue`.",
      prerequisites: [
        "1. Create a GitHub Personal Access Token (PAT) and paste it when prompted by **Add** / **Configure MCP…**.",
      ].join("\n"),
      resources: [
        { label: "GitHub MCP Server Repository", url: "https://github.com/github/github-mcp-server", kind: "github" },
      ],
    },
  },
  "arize-ax": {
    version: "1.1.0",
    developer: "Arize AI",
    websiteUrl: "https://docs.arize.com",
    prompts: [
      "Query recent high-latency LLM traces in Arize AX and group by tool call",
      "Evaluate our prompt v3 against the golden QA dataset",
      "Find hallucination spikes across production agent runs",
    ],
    overviewDoc: {
      heading: "Arize AX",
      lead: "Inspect LLM traces, curate datasets, run automated evals, and optimize prompts with [Arize AX](https://docs.arize.com).",
      skillsTable: [
        { skill: "arize-ax", description: "Trace inspection, Phoenix/OTel instrumentation, dataset curation, and prompt evaluation." },
      ],
      prerequisites: ["1. Set `ARIZE_API_KEY` and `ARIZE_SPACE_ID` in your environment."].join("\n"),
      resources: [{ label: "Arize Documentation", url: "https://docs.arize.com", kind: "link" }],
    },
  },
  auth0: {
    version: "1.2.0",
    developer: "Auth0",
    websiteUrl: "https://auth0.com/docs",
    prompts: [
      "Add Auth0 Universal Login with PKCE to our React + API app",
      "Configure RBAC permissions and organization SSO claims in JWT middleware",
      "Set up MFA step-up authentication for sensitive billing endpoints",
    ],
    overviewDoc: {
      heading: "Auth0",
      lead: "Implement production authentication, MFA, Enterprise SSO, Organizations, and RBAC with [Auth0](https://auth0.com/docs).",
      skillsTable: [
        { skill: "auth0", description: "SDK integration, JWT verification, Organizations, RBAC scopes, and Auth0 Actions." },
      ],
      resources: [{ label: "Auth0 Documentation", url: "https://auth0.com/docs", kind: "link" }],
    },
  },
  sentry: {
    version: "1.6.0",
    developer: "Sentry",
    websiteUrl: "https://docs.sentry.io/product/sentry-mcp",
    repositoryUrl: "https://github.com/getsentry/sentry-mcp",
    prompts: [
      "Find the top 5 unresolved Sentry errors in production today",
      "Inspect the stack trace and breadcrumbs for issue PROJ-842 and propose a fix",
      "Compare crash-free session rates before and after release 2.4.0",
    ],
    mcpServers: [
      {
        name: "sentry",
        url: "https://mcp.sentry.dev/mcp",
        domain: "mcp.sentry.dev",
        authBadge: "OAUTH",
        tokens: 780,
        tools: [
          { name: "search_issues", description: "Query Sentry issues by environment, release, or stack trace.", tokens: 200 },
          { name: "get_issue_details", description: "Read full exception frames, breadcrumbs, tags, and user impact.", tokens: 210 },
          { name: "analyze_issue_with_seer", description: "Run root-cause analysis against recent commits and stack traces.", tokens: 195 },
          { name: "list_releases", description: "Check release health, crash-free rates, and regressions.", tokens: 175 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Sentry",
      lead: "Investigate production exceptions, trace slow transactions, and monitor release health via [Sentry MCP](https://docs.sentry.io/product/sentry-mcp).",
      skillsTable: [
        { skill: "sentry", description: "Pull live Sentry stack traces, breadcrumbs, and release health directly into your debugging session." },
      ],
      mcpServerSummary:
        "- `sentry` (`https://mcp.sentry.dev/mcp`): Provides `search_issues`, `get_issue_details`, `analyze_issue_with_seer`, and `list_releases`.",
      prerequisites: ["1. Click **Add** to sign in with Sentry OAuth."].join("\n"),
      resources: [
        { label: "Sentry MCP Docs", url: "https://docs.sentry.io/product/sentry-mcp", kind: "link" },
        { label: "GitHub Repository (getsentry/sentry-mcp)", url: "https://github.com/getsentry/sentry-mcp", kind: "github" },
      ],
    },
  },
  supabase: {
    version: "1.7.0",
    developer: "Supabase",
    websiteUrl: "https://supabase.com/docs/guides/getting-started/mcp",
    repositoryUrl: "https://github.com/supabase-community/supabase-mcp",
    prompts: [
      "Inspect our Postgres tables and audit Row Level Security (RLS) policies",
      "Draft and apply a migration adding an indexed `audit_logs` table",
      "Check recent Edge Function logs and generate updated TypeScript DB types",
    ],
    mcpServers: [
      {
        name: "supabase",
        url: "https://mcp.supabase.com/mcp",
        domain: "mcp.supabase.com",
        authBadge: "OAUTH",
        tokens: 820,
        tools: [
          { name: "list_tables", description: "Inspect schemas, columns, foreign keys, and RLS status.", tokens: 195 },
          { name: "execute_sql", description: "Run read or migration SQL queries against a Supabase project.", tokens: 215 },
          { name: "apply_migration", description: "Record and apply versioned SQL schema migrations.", tokens: 210 },
          { name: "generate_typescript_types", description: "Generate strict TypeScript definitions from live Postgres schemas.", tokens: 200 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Supabase",
      lead: "Query Postgres schemas, verify Row Level Security policies, apply migrations, and manage Edge Functions via [Supabase MCP](https://supabase.com/docs/guides/getting-started/mcp).",
      skillsTable: [
        { skill: "supabase", description: "Schema inspection, SQL migrations, RLS security audits, Edge Functions, and TypeScript type generation." },
      ],
      mcpServerSummary:
        "- `supabase` (`https://mcp.supabase.com/mcp`): Exposes `list_tables`, `execute_sql`, `apply_migration`, and `generate_typescript_types`.",
      prerequisites: ["1. Click **Add** to authorize your Supabase organization via OAuth."].join("\n"),
      resources: [
        { label: "Supabase MCP Guide", url: "https://supabase.com/docs/guides/getting-started/mcp", kind: "link" },
        { label: "GitHub Repository (supabase-community/supabase-mcp)", url: "https://github.com/supabase-community/supabase-mcp", kind: "github" },
      ],
    },
  },
  playwright: {
    version: "1.5.0",
    developer: "Microsoft",
    websiteUrl: "https://playwright.dev",
    repositoryUrl: "https://github.com/microsoft/playwright-mcp",
    prompts: [
      "Open localhost:5173, walk through the sign-up flow, and verify error states",
      "Generate a Playwright end-to-end spec for the checkout wizard",
      "Capture screenshots across desktop and mobile viewports and check layout",
    ],
    mcpServers: [
      {
        name: "playwright",
        url: "npx -y @playwright/mcp@latest",
        domain: "localhost",
        authBadge: "NONE",
        noSignInNeeded: true,
        tokens: 790,
        tools: [
          { name: "browser_navigate", description: "Open a URL in a real Playwright-controlled browser.", tokens: 185 },
          { name: "browser_snapshot", description: "Capture structured accessibility snapshot for deterministic clicking and filling.", tokens: 210 },
          { name: "browser_click", description: "Click interactive elements by accessible ref.", tokens: 195 },
          { name: "browser_take_screenshot", description: "Capture viewport or full-page visual screenshots.", tokens: 200 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Playwright",
      lead: "Drive real Chromium, Firefox, and WebKit browsers using accessibility snapshots with [Playwright MCP](https://github.com/microsoft/playwright-mcp).",
      skillsTable: [
        { skill: "playwright", description: "Interactive browser automation, end-to-end test authoring, visual verification, and flake debugging." },
      ],
      mcpServerSummary:
        "- `playwright` (`npx -y @playwright/mcp@latest`): Provides `browser_navigate`, `browser_snapshot`, `browser_click`, and `browser_take_screenshot`.",
      prerequisites: ["1. Node.js 18+ (Playwright browsers install automatically on first run)."].join("\n"),
      resources: [
        { label: "Playwright Documentation", url: "https://playwright.dev", kind: "link" },
        { label: "GitHub Repository (microsoft/playwright-mcp)", url: "https://github.com/microsoft/playwright-mcp", kind: "github" },
      ],
    },
  },
  base44: {
    version: "1.0.4",
    developer: "Base44",
    websiteUrl: "https://base44.com",
    prompts: [
      "Scaffold a Base44 full-stack entity schema and CRUD endpoints",
      "Sync local CLI changes to our Base44 preview environment",
      "Add role-based access rules to the Orders collection",
    ],
    overviewDoc: {
      heading: "Base44",
      lead: "Build, configure, and deploy full-stack applications with the [Base44](https://base44.com) CLI and SDK.",
      skillsTable: [
        { skill: "base44", description: "Entity schemas, Base44 SDK data hooks, auth rules, and CLI deployments." },
      ],
      resources: [{ label: "Base44 Website", url: "https://base44.com", kind: "link" }],
    },
  },
  "better-stack": {
    version: "1.1.0",
    developer: "Better Stack",
    websiteUrl: "https://betterstack.com/docs",
    prompts: [
      "Summarize active incidents and who is currently on call",
      "Query structured logs for HTTP 5xx spikes over the last 30 minutes",
      "Inspect uptime monitor latency trends across regions",
    ],
    mcpServers: [
      {
        name: "better-stack",
        url: "https://mcp.betterstack.com/mcp",
        domain: "mcp.betterstack.com",
        authBadge: "BEARER",
        tokens: 580,
        tools: [
          { name: "query_logs", description: "Run SQL/ClickHouse queries across Better Stack telemetry logs.", tokens: 300 },
          { name: "list_incidents", description: "List active and recent on-call incidents and timelines.", tokens: 280 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Better Stack",
      lead: "Query production logs, inspect traces, and triage on-call incidents with [Better Stack](https://betterstack.com/docs).",
      skillsTable: [
        { skill: "better-stack", description: "Incident triage, log analytics queries, and uptime SLA inspection." },
      ],
      mcpServerSummary: "- `better-stack` (`https://mcp.betterstack.com/mcp`): Exposes `query_logs` and `list_incidents`.",
      resources: [{ label: "Better Stack Docs", url: "https://betterstack.com/docs", kind: "link" }],
    },
  },
  browserbase: {
    version: "1.1.2",
    developer: "Browserbase",
    websiteUrl: "https://docs.browserbase.com",
    repositoryUrl: "https://github.com/browserbase/mcp-server-browserbase",
    prompts: [
      "Launch a headless cloud browser session and extract pricing tables",
      "Test our staging flow from a clean cloud browser session",
      "Capture a full-page screenshot and DOM state of the rendered SPA",
    ],
    mcpServers: [
      {
        name: "browserbase",
        url: "npx -y @browserbasehq/mcp-server-browserbase",
        domain: "api.browserbase.com",
        authBadge: "BEARER",
        tokens: 610,
        tools: [
          { name: "browserbase_session_create", description: "Spin up an isolated cloud browser session.", tokens: 205 },
          { name: "browserbase_stagehand_act", description: "Perform natural-language UI interactions in the cloud browser.", tokens: 205 },
          { name: "browserbase_stagehand_extract", description: "Extract structured JSON data from dynamic web pages.", tokens: 200 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Browserbase",
      lead: "Run scalable, isolated cloud browser sessions for automation and structured extraction with [Browserbase](https://docs.browserbase.com).",
      skillsTable: [
        { skill: "browserbase", description: "Cloud browser orchestration, Stagehand actions, and structured DOM extraction." },
      ],
      mcpServerSummary:
        "- `browserbase` (`npx -y @browserbasehq/mcp-server-browserbase`): Exposes `browserbase_session_create`, `browserbase_stagehand_act`, and `browserbase_stagehand_extract`.",
      resources: [
        { label: "Browserbase Docs", url: "https://docs.browserbase.com", kind: "link" },
        { label: "GitHub Repository (browserbase/mcp-server-browserbase)", url: "https://github.com/browserbase/mcp-server-browserbase", kind: "github" },
      ],
    },
  },
  clerk: {
    version: "1.3.0",
    developer: "Clerk",
    websiteUrl: "https://clerk.com/docs",
    prompts: [
      "Add Clerk middleware and protected App Router routes in Next.js",
      "Wire Clerk Organizations and role-based permissions into our API",
      "Set up Clerk webhook signature verification for user sync",
    ],
    overviewDoc: {
      heading: "Clerk",
      lead: "Add complete authentication, user profiles, Organizations, and session security with [Clerk](https://clerk.com/docs).",
      skillsTable: [
        { skill: "clerk", description: "Next.js/React/Express middleware, Organizations, webhooks, and custom sign-in flows." },
      ],
      resources: [{ label: "Clerk Documentation", url: "https://clerk.com/docs", kind: "link" }],
    },
  },
  neon: {
    version: "1.4.0",
    developer: "Neon",
    websiteUrl: "https://neon.tech/docs/ai/neon-mcp-server",
    repositoryUrl: "https://github.com/neondatabase/mcp-server-neon",
    prompts: [
      "Create an isolated Neon Postgres branch to test this schema migration",
      "Run EXPLAIN ANALYZE on our slowest reporting query",
      "Inspect table indexes and suggest composite indexes for `orders`",
    ],
    mcpServers: [
      {
        name: "neon",
        url: "https://mcp.neon.tech/mcp",
        domain: "mcp.neon.tech",
        authBadge: "OAUTH",
        tokens: 760,
        tools: [
          { name: "list_projects", description: "List Neon Postgres projects and active branches.", tokens: 180 },
          { name: "create_branch", description: "Create an instant copy-on-write database branch for testing.", tokens: 200 },
          { name: "run_sql", description: "Execute SQL queries and inspect query plans.", tokens: 195 },
          { name: "prepare_database_migration", description: "Safely stage and verify migrations on a temporary branch.", tokens: 185 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Neon",
      lead: "Branch serverless Postgres databases, test migrations safely, and tune SQL queries via [Neon MCP](https://neon.tech/docs/ai/neon-mcp-server).",
      skillsTable: [
        { skill: "neon", description: "Branch-based schema migrations, query plan analysis, and Postgres performance tuning." },
      ],
      mcpServerSummary:
        "- `neon` (`https://mcp.neon.tech/mcp`): Provides `list_projects`, `create_branch`, `run_sql`, and `prepare_database_migration`.",
      prerequisites: ["1. Click **Add** to authorize your Neon account via OAuth."].join("\n"),
      resources: [
        { label: "Neon MCP Docs", url: "https://neon.tech/docs/ai/neon-mcp-server", kind: "link" },
        { label: "GitHub Repository (neondatabase/mcp-server-neon)", url: "https://github.com/neondatabase/mcp-server-neon", kind: "github" },
      ],
    },
  },
  posthog: {
    version: "1.3.1",
    developer: "PostHog",
    websiteUrl: "https://posthog.com/docs/model-context-protocol",
    repositoryUrl: "https://github.com/PostHog/mcp",
    prompts: [
      "Query weekly active user retention and funnel drop-off in PostHog",
      "List active feature flags and check rollout percentages",
      "Find which onboarding step has the highest abandonment rate",
    ],
    mcpServers: [
      {
        name: "posthog",
        url: "https://mcp.posthog.com/mcp",
        domain: "mcp.posthog.com",
        authBadge: "OAUTH",
        tokens: 690,
        tools: [
          { name: "query_hogql", description: "Run HogQL analytics queries against PostHog event streams.", tokens: 240 },
          { name: "list_feature_flags", description: "Inspect feature flag targeting rules and rollout states.", tokens: 225 },
          { name: "list_insights", description: "Read saved funnels, trends, and retention insights.", tokens: 225 },
        ],
      },
    ],
    overviewDoc: {
      heading: "PostHog",
      lead: "Query product analytics, run HogQL, and manage feature flags directly via [PostHog MCP](https://posthog.com/docs/model-context-protocol).",
      skillsTable: [
        { skill: "posthog", description: "Funnel and retention analysis, HogQL queries, feature flags, and event instrumentation." },
      ],
      mcpServerSummary: "- `posthog` (`https://mcp.posthog.com/mcp`): Exposes `query_hogql`, `list_feature_flags`, and `list_insights`.",
      resources: [
        { label: "PostHog MCP Docs", url: "https://posthog.com/docs/model-context-protocol", kind: "link" },
        { label: "GitHub Repository (PostHog/mcp)", url: "https://github.com/PostHog/mcp", kind: "github" },
      ],
    },
  },
  datadog: {
    version: "1.2.4",
    developer: "Datadog",
    websiteUrl: "https://docs.datadoghq.com",
    prompts: [
      "Check triggered Datadog monitors and alert history for checkout-api",
      "Search error logs across the last 2 hours grouped by service",
      "Compare p99 latency metrics before and after today's deploy",
    ],
    mcpServers: [
      {
        name: "datadog",
        url: "https://mcp.datadoghq.com/api/unstable/mcp-server/mcp",
        domain: "mcp.datadoghq.com",
        authBadge: "OAUTH",
        tokens: 740,
        tools: [
          { name: "search_logs", description: "Search Datadog logs by service, status, and timeframe.", tokens: 250 },
          { name: "list_monitors", description: "List triggered and muted Datadog alert monitors.", tokens: 240 },
          { name: "query_metrics", description: "Query time-series APM and infrastructure metrics.", tokens: 250 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Datadog",
      lead: "Correlate monitors, APM metrics, traces, and production logs directly from [Datadog](https://docs.datadoghq.com).",
      skillsTable: [
        { skill: "datadog", description: "Monitor triage, log search, latency regression investigation, and incident context." },
      ],
      mcpServerSummary:
        "- `datadog` (`https://mcp.datadoghq.com/api/unstable/mcp-server/mcp`): Provides `search_logs`, `list_monitors`, and `query_metrics`.",
      resources: [{ label: "Datadog Documentation", url: "https://docs.datadoghq.com", kind: "link" }],
    },
  },
  firecrawl: {
    version: "1.4.2",
    developer: "Firecrawl",
    websiteUrl: "https://docs.firecrawl.dev/mcp-server",
    repositoryUrl: "https://github.com/mendableai/firecrawl-mcp-server",
    prompts: [
      "Scrape this API changelog page into clean Markdown and extract breaking changes",
      "Crawl the docs subdomain and map all reference URLs",
      "Extract structured pricing tiers from these competitor pages",
    ],
    mcpServers: [
      {
        name: "firecrawl",
        url: "npx -y firecrawl-mcp",
        domain: "api.firecrawl.dev",
        authBadge: "BEARER",
        tokens: 650,
        tools: [
          { name: "firecrawl_scrape", description: "Scrape any URL into clean LLM-ready Markdown.", tokens: 215 },
          { name: "firecrawl_crawl", description: "Crawl multi-page documentation sites with depth controls.", tokens: 225 },
          { name: "firecrawl_extract", description: "Extract schema-validated JSON data from web pages.", tokens: 210 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Firecrawl",
      lead: "Fetch, crawl, and extract clean Markdown or structured JSON from modern JS-rendered websites with [Firecrawl](https://docs.firecrawl.dev/mcp-server).",
      skillsTable: [
        { skill: "firecrawl", description: "Clean web scraping, site mapping, multi-page crawling, and structured web extraction." },
      ],
      mcpServerSummary:
        "- `firecrawl` (`npx -y firecrawl-mcp`): Provides `firecrawl_scrape`, `firecrawl_crawl`, and `firecrawl_extract`.",
      resources: [
        { label: "Firecrawl MCP Docs", url: "https://docs.firecrawl.dev/mcp-server", kind: "link" },
        { label: "GitHub Repository (mendableai/firecrawl-mcp-server)", url: "https://github.com/mendableai/firecrawl-mcp-server", kind: "github" },
      ],
    },
  },

  // ── Business ───────────────────────────────────────────────────────────────
  bigin: {
    version: "1.0.5",
    developer: "Zoho",
    websiteUrl: "https://www.bigin.com/developer",
    prompts: [
      "Review deals closing this week in our Sales Pipeline",
      "Find recent contact notes and schedule a follow-up task",
      "Summarize pipeline conversion by stage for this quarter",
    ],
    mcpServers: [
      {
        name: "bigin",
        url: "https://mcp.bigin.com/mcp",
        domain: "mcp.bigin.com",
        authBadge: "OAUTH",
        tokens: 520,
        tools: [
          { name: "list_deals", description: "Query Bigin CRM pipelines, stages, and deal amounts.", tokens: 260 },
          { name: "search_contacts", description: "Search contacts, companies, and call notes.", tokens: 260 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Bigin",
      lead: "Review CRM pipelines, inspect contact history, and plan follow-ups in [Bigin by Zoho](https://www.bigin.com/developer).",
      skillsTable: [{ skill: "bigin", description: "Pipeline reporting, contact lookup, and deal stage management." }],
      mcpServerSummary: "- `bigin` (`https://mcp.bigin.com/mcp`): Exposes `list_deals` and `search_contacts`.",
      resources: [{ label: "Bigin Developer Docs", url: "https://www.bigin.com/developer", kind: "link" }],
    },
  },
  databricks: {
    version: "1.3.0",
    developer: "Databricks",
    websiteUrl: "https://docs.databricks.com",
    prompts: [
      "Scaffold a Databricks Asset Bundle (DAB) for our Lakeflow pipeline",
      "Optimize this Spark SQL query and inspect Delta table partitioning",
      "Configure a Model Serving endpoint and check job run failures",
    ],
    overviewDoc: {
      heading: "Databricks",
      lead: "Build data pipelines, Lakeflow Jobs, Databricks Apps, Model Serving endpoints, and Asset Bundles with [Databricks](https://docs.databricks.com).",
      skillsTable: [
        { skill: "databricks", description: "Databricks CLI, Asset Bundles (DABs), Spark Declarative Pipelines, Lakebase, and Unity Catalog." },
      ],
      prerequisites: ["1. Install the Databricks CLI and configure a profile in `~/.databrickscfg`."].join("\n"),
      resources: [{ label: "Databricks Documentation", url: "https://docs.databricks.com", kind: "link" }],
    },
  },
  stripe: {
    version: "1.6.0",
    developer: "Stripe",
    websiteUrl: "https://docs.stripe.com/mcp",
    repositoryUrl: "https://github.com/stripe/agent-toolkit",
    prompts: [
      "Inspect recent failed webhook deliveries and payment intent errors",
      "List active subscription prices and create a test checkout link",
      "Verify our webhook signature handler against Stripe's current API version",
    ],
    mcpServers: [
      {
        name: "stripe",
        url: "https://mcp.stripe.com",
        domain: "mcp.stripe.com",
        authBadge: "OAUTH",
        tokens: 770,
        tools: [
          { name: "list_customers", description: "Search Stripe customers and active subscriptions.", tokens: 190 },
          { name: "list_payment_intents", description: "Inspect payment intents, decline codes, and settlement status.", tokens: 205 },
          { name: "list_invoices", description: "Read invoice line items, drafts, and billing status.", tokens: 190 },
          { name: "search_documentation", description: "Search current Stripe API references and integration guides.", tokens: 185 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Stripe",
      lead: "Inspect customers, invoices, payment intents, and official Stripe docs directly through [Stripe MCP](https://docs.stripe.com/mcp).",
      skillsTable: [
        { skill: "stripe", description: "Billing debugging, Checkout/Elements integration, webhook verification, and subscription management." },
      ],
      mcpServerSummary:
        "- `stripe` (`https://mcp.stripe.com`): Provides `list_customers`, `list_payment_intents`, `list_invoices`, and `search_documentation`.",
      prerequisites: ["1. Click **Add** to authorize your Stripe account (test mode recommended during development)."].join("\n"),
      resources: [
        { label: "Stripe MCP Docs", url: "https://docs.stripe.com/mcp", kind: "link" },
        { label: "GitHub Repository (stripe/agent-toolkit)", url: "https://github.com/stripe/agent-toolkit", kind: "github" },
      ],
    },
  },
  intercom: {
    version: "1.1.0",
    developer: "Intercom",
    websiteUrl: "https://developers.intercom.com",
    prompts: [
      "Summarize top customer bug reports in Intercom from the last 7 days",
      "Search conversations mentioning OAuth sign-in errors",
      "Draft a help-center troubleshooting reply for ticket #4812",
    ],
    mcpServers: [
      {
        name: "intercom",
        url: "https://mcp.intercom.com/mcp",
        domain: "mcp.intercom.com",
        authBadge: "OAUTH",
        tokens: 550,
        tools: [
          { name: "search_conversations", description: "Search Intercom support conversations by keyword, tag, or state.", tokens: 280 },
          { name: "get_contact", description: "Look up customer profiles, companies, and recent tickets.", tokens: 270 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Intercom",
      lead: "Turn customer support threads into actionable engineering insights with [Intercom](https://developers.intercom.com) MCP.",
      skillsTable: [{ skill: "intercom", description: "Search support conversations, cluster recurring bug reports, and draft customer replies." }],
      mcpServerSummary: "- `intercom` (`https://mcp.intercom.com/mcp`): Exposes `search_conversations` and `get_contact`.",
      resources: [{ label: "Intercom Developers", url: "https://developers.intercom.com", kind: "link" }],
    },
  },
  "levels-fyi": {
    version: "1.0.2",
    developer: "Levels.fyi",
    websiteUrl: "https://www.levels.fyi",
    prompts: [
      "Compare Staff Software Engineer total compensation bands in SF vs NYC",
      "Look up leveling equivalents across L5/E5/Senior roles",
      "Search open senior Rust and TypeScript roles",
    ],
    mcpServers: [
      {
        name: "levels-fyi",
        url: "https://mcp.levels.fyi/mcp",
        domain: "mcp.levels.fyi",
        authBadge: "OAUTH",
        noSignInNeeded: true,
        tokens: 440,
        tools: [
          { name: "get_compensation_data", description: "Query verified salary, equity, and bonus benchmarks by role and location.", tokens: 230 },
          { name: "search_jobs", description: "Search open engineering and product roles with compensation ranges.", tokens: 210 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Levels.fyi",
      lead: "Query verified compensation benchmarks, level mappings, and job listings from [Levels.fyi](https://www.levels.fyi).",
      skillsTable: [{ skill: "levels-fyi", description: "Compensation benchmarking, level comparisons, and role market research." }],
      mcpServerSummary: "- `levels-fyi` (`https://mcp.levels.fyi/mcp`): Exposes `get_compensation_data` and `search_jobs`.",
      resources: [{ label: "Levels.fyi", url: "https://www.levels.fyi", kind: "link" }],
    },
  },
  semrush: {
    version: "1.0.4",
    developer: "Semrush",
    websiteUrl: "https://developer.semrush.com",
    prompts: [
      "Audit organic keyword rankings and content gaps for our docs site",
      "Compare search volume and difficulty for our top 15 landing page terms",
      "Check technical SEO crawl warnings and broken canonical tags",
    ],
    mcpServers: [
      {
        name: "semrush",
        url: "https://mcp.semrush.com/mcp",
        domain: "mcp.semrush.com",
        authBadge: "OAUTH",
        tokens: 530,
        tools: [
          { name: "keyword_overview", description: "Fetch live search volume, difficulty, and SERP intent for keywords.", tokens: 265 },
          { name: "domain_overview", description: "Inspect organic traffic, top pages, and competitor overlap.", tokens: 265 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Semrush",
      lead: "Run live keyword research, domain audits, and competitor SEO analysis with [Semrush](https://developer.semrush.com).",
      skillsTable: [{ skill: "semrush", description: "Keyword research, organic traffic analysis, and technical SEO audits." }],
      mcpServerSummary: "- `semrush` (`https://mcp.semrush.com/mcp`): Exposes `keyword_overview` and `domain_overview`.",
      resources: [{ label: "Semrush Developer Docs", url: "https://developer.semrush.com", kind: "link" }],
    },
  },
  hubspot: {
    version: "1.2.0",
    developer: "HubSpot",
    websiteUrl: "https://developers.hubspot.com",
    prompts: [
      "Summarize enterprise deals in the Negotiation stage this month",
      "Look up recent tickets and contact activity for Acme Corp",
      "Draft a quarterly renewal summary from CRM engagement notes",
    ],
    mcpServers: [
      {
        name: "hubspot",
        url: "https://mcp.hubspot.com/mcp",
        domain: "mcp.hubspot.com",
        authBadge: "OAUTH",
        tokens: 610,
        tools: [
          { name: "search_crm_objects", description: "Search HubSpot contacts, companies, deals, and tickets.", tokens: 310 },
          { name: "get_object_engagements", description: "Read emails, notes, and call summaries tied to CRM records.", tokens: 300 },
        ],
      },
    ],
    overviewDoc: {
      heading: "HubSpot",
      lead: "Query contacts, companies, deals, and support tickets in your [HubSpot](https://developers.hubspot.com) CRM.",
      skillsTable: [{ skill: "hubspot", description: "CRM search, deal pipeline summaries, and customer engagement context." }],
      mcpServerSummary: "- `hubspot` (`https://mcp.hubspot.com/mcp`): Provides `search_crm_objects` and `get_object_engagements`.",
      resources: [{ label: "HubSpot Developers", url: "https://developers.hubspot.com", kind: "link" }],
    },
  },
  quickbooks: {
    version: "1.0.3",
    developer: "Intuit",
    websiteUrl: "https://developer.intuit.com",
    prompts: [
      "List overdue invoices and total accounts receivable for this month",
      "Summarize cloud infrastructure expenses by vendor this quarter",
      "Generate a P&L snapshot comparing Q3 vs Q4",
    ],
    mcpServers: [
      {
        name: "quickbooks",
        url: "https://mcp.quickbooks.intuit.com/mcp",
        domain: "mcp.quickbooks.intuit.com",
        authBadge: "OAUTH",
        tokens: 540,
        tools: [
          { name: "query_invoices", description: "Query open, paid, and overdue invoices in QuickBooks.", tokens: 270 },
          { name: "run_financial_report", description: "Generate P&L, balance sheet, and expense summaries.", tokens: 270 },
        ],
      },
    ],
    overviewDoc: {
      heading: "QuickBooks",
      lead: "Inspect invoices, expenses, and financial statements directly from [QuickBooks](https://developer.intuit.com).",
      skillsTable: [{ skill: "quickbooks", description: "Invoice tracking, expense categorization, and financial reporting." }],
      mcpServerSummary: "- `quickbooks` (`https://mcp.quickbooks.intuit.com/mcp`): Exposes `query_invoices` and `run_financial_report`.",
      resources: [{ label: "Intuit Developer Portal", url: "https://developer.intuit.com", kind: "link" }],
    },
  },

  // ── More Plugins ───────────────────────────────────────────────────────────
  looker: {
    version: "1.2.0",
    developer: "Google",
    websiteUrl: "https://cloud.google.com/looker/docs",
    prompts: [
      "Run the Monthly Revenue saved Look and highlight anomalies",
      "Validate LookML measure definitions in `orders.view.lkml`",
      "Explore weekly cohort retention from the `analytics` Explore",
    ],
    mcpServers: [
      {
        name: "looker",
        url: "https://looker.googleapis.com/mcp",
        domain: "looker.googleapis.com",
        authBadge: "OAUTH",
        tokens: 680,
        tools: [
          { name: "run_look", description: "Execute a saved Look and return tabular results.", tokens: 225 },
          { name: "query_explore", description: "Run ad-hoc dimension and measure queries against a Looker Explore.", tokens: 235 },
          { name: "validate_lookml", description: "Validate LookML model and view syntax before committing.", tokens: 220 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Looker",
      lead: "Explore governed BI data, run saved Looks, and validate LookML models through the managed [Looker](https://cloud.google.com/looker/docs) MCP server.",
      skillsTable: [{ skill: "looker", description: "Run Explores and Looks, build dashboards, and validate LookML views and models." }],
      mcpServerSummary: "- `looker` (`https://looker.googleapis.com/mcp`): Provides `run_look`, `query_explore`, and `validate_lookml`.",
      resources: [{ label: "Looker Documentation", url: "https://cloud.google.com/looker/docs", kind: "link" }],
    },
  },
  harvey: {
    version: "1.1.0",
    developer: "Harvey",
    websiteUrl: "https://www.harvey.ai",
    prompts: [
      "Review this SaaS MSA against our Vault playbook and flag indemnity gaps",
      "Summarize data-processing obligations across our vendor DPAs",
      "Draft redline language for the limitation-of-liability clause",
    ],
    mcpServers: [
      {
        name: "harvey",
        url: "https://mcp.harvey.ai/mcp",
        domain: "mcp.harvey.ai",
        authBadge: "OAUTH",
        tokens: 590,
        tools: [
          { name: "vault_query", description: "Run structured Q&A across documents stored in Harvey Vault.", tokens: 300 },
          { name: "legal_research", description: "Query specialized legal knowledge sources with citations.", tokens: 290 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Harvey",
      lead: "Bring specialized legal AI, Vault document analysis, and contract review workflows into TerminalX with [Harvey](https://www.harvey.ai).",
      skillsTable: [{ skill: "harvey", description: "Contract review, Vault Q&A, playbook checks, and legal source research." }],
      mcpServerSummary: "- `harvey` (`https://mcp.harvey.ai/mcp`): Exposes `vault_query` and `legal_research`.",
      resources: [{ label: "Harvey Website", url: "https://www.harvey.ai", kind: "link" }],
    },
  },
  n8n: {
    version: "1.3.0",
    developer: "n8n",
    websiteUrl: "https://docs.n8n.io",
    repositoryUrl: "https://github.com/n8n-io/n8n",
    prompts: [
      "Build an n8n workflow JSON that routes GitHub webhooks to Slack and Linear",
      "Inspect failed executions on our nightly sync workflow",
      "Validate node credentials and expressions before importing",
    ],
    mcpServers: [
      {
        name: "n8n",
        url: "https://mcp.n8n.io/mcp",
        domain: "mcp.n8n.io",
        authBadge: "BEARER",
        tokens: 610,
        tools: [
          { name: "list_workflows", description: "List active and draft n8n workflows and trigger nodes.", tokens: 205 },
          { name: "get_execution", description: "Inspect node inputs, outputs, and errors for a workflow run.", tokens: 205 },
          { name: "run_workflow", description: "Trigger an n8n workflow execution with a JSON payload.", tokens: 200 },
        ],
      },
    ],
    overviewDoc: {
      heading: "n8n",
      lead: "Design, test, and debug visual automations and AI agent workflows on [n8n](https://docs.n8n.io).",
      skillsTable: [{ skill: "n8n", description: "Workflow JSON authoring, node expression debugging, and execution inspection." }],
      mcpServerSummary: "- `n8n` (`https://mcp.n8n.io/mcp`): Provides `list_workflows`, `get_execution`, and `run_workflow`.",
      resources: [
        { label: "n8n Documentation", url: "https://docs.n8n.io", kind: "link" },
        { label: "GitHub Repository (n8n-io/n8n)", url: "https://github.com/n8n-io/n8n", kind: "github" },
      ],
    },
  },
  adspirer: {
    version: "1.0.2",
    developer: "Adspirer",
    websiteUrl: "https://adspirer.com",
    prompts: [
      "Compare ROAS and CPA across Google Ads and Meta campaigns this month",
      "Flag campaigns whose click-through rate dropped >20% week over week",
      "Summarize ad spend pacing against our Q4 marketing budget",
    ],
    mcpServers: [
      {
        name: "adspirer",
        url: "https://mcp.adspirer.com/mcp",
        domain: "mcp.adspirer.com",
        authBadge: "OAUTH",
        tokens: 490,
        tools: [
          { name: "get_campaign_metrics", description: "Read spend, impressions, clicks, conversions, and ROAS metrics.", tokens: 245 },
          { name: "compare_channels", description: "Compare attribution and efficiency across ad channels.", tokens: 245 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Adspirer Marketing Analytics",
      lead: "Read-only paid media reporting for campaign spend, clicks, conversions, and ROAS across channels.",
      skillsTable: [{ skill: "adspirer", description: "Cross-channel campaign performance analysis and budget pacing reports." }],
      mcpServerSummary: "- `adspirer` (`https://mcp.adspirer.com/mcp`): Exposes `get_campaign_metrics` and `compare_channels`.",
      resources: [{ label: "Adspirer", url: "https://adspirer.com", kind: "link" }],
    },
  },
  "any-do": {
    version: "1.0.3",
    developer: "Any.do",
    websiteUrl: "https://www.any.do",
    prompts: [
      "List my tasks due today in Any.do and group them by board",
      "Add action items from this meeting summary to my Personal list",
      "Check overdue items on the Sprint Launch workspace board",
    ],
    mcpServers: [
      {
        name: "any-do",
        url: "https://mcp.any.do/mcp",
        domain: "mcp.any.do",
        authBadge: "OAUTH",
        tokens: 460,
        tools: [
          { name: "list_tasks", description: "Fetch personal and workspace board tasks from Any.do.", tokens: 230 },
          { name: "create_task", description: "Add tasks with due dates and board assignments.", tokens: 230 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Any.do",
      lead: "Organize personal to-dos, workspace boards, and daily reminders directly from [Any.do](https://www.any.do).",
      skillsTable: [{ skill: "any-do", description: "Task triage, daily planning, and board updates." }],
      mcpServerSummary: "- `any-do` (`https://mcp.any.do/mcp`): Provides `list_tasks` and `create_task`.",
      resources: [{ label: "Any.do", url: "https://www.any.do", kind: "link" }],
    },
  },
  boardwise: {
    version: "1.0.1",
    developer: "BoardWise",
    websiteUrl: "https://boardwise.ai",
    prompts: [
      "Outline standard documentation needed for a state licensing board renewal",
      "Summarize continuing-education compliance checklists by jurisdiction",
      "Draft a structured timeline for responding to a board inquiry",
    ],
    overviewDoc: {
      heading: "BoardWise",
      lead: "Structured compliance checklists and general educational guidance for licensed professionals navigating board processes.",
      skillsTable: [{ skill: "boardwise", description: "Licensing checklists, renewal timelines, and structured documentation preparation." }],
      resources: [{ label: "BoardWise", url: "https://boardwise.ai", kind: "link" }],
    },
  },
};

/** Build a clean default overviewDoc when a catalog item doesn't supply one explicitly. */
export function buildDefaultOverviewDoc(args: {
  title: string;
  description: string;
  overview: string;
  commands: readonly PluginCommand[];
  mcpServers: readonly PluginMcpServerSpec[];
  prompts: readonly string[];
  websiteUrl: string | null;
  repositoryUrl: string | null;
}): PluginOverviewDoc {
  const skillsTable: PluginSkillTableRow[] = args.commands.map((cmd) => ({
    skill: cmd.command.replace(/^\/+/, ""),
    description: cmd.description,
  }));
  const mcpServerSummary = args.mcpServers.length > 0
    ? args.mcpServers
        .map((server) => {
          const toolNames = server.tools.map((t) => `\`${t.name}\``).join(", ");
          return toolNames
            ? `- \`${server.name}\` (\`${server.url}\`): Provides ${toolNames}.`
            : `- \`${server.name}\` (\`${server.url}\`): Connects your agent directly to ${args.title}.`;
        })
        .join("\n")
    : undefined;
  const resources: PluginResourceLink[] = [];
  if (args.websiteUrl) resources.push({ label: `${args.title} Documentation`, url: args.websiteUrl, kind: "link" });
  if (args.repositoryUrl) resources.push({ label: "GitHub Repository", url: args.repositoryUrl, kind: "github" });

  return {
    heading: args.title,
    lead: args.overview || args.description,
    skillsTable,
    mcpServerSummary,
    examplePrompts: args.prompts.map((p) => `"${p}"`),
    resources: resources.length > 0 ? resources : undefined,
  };
}
