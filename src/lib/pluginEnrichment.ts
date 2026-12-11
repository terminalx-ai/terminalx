import type {
  PluginCommand,
  PluginMcpServerSpec,
  PluginOverviewDoc,
  PluginResourceLink,
  PluginSkillTableRow,
} from "@/lib/pluginCatalog";

export interface PluginEnrichment {
  version?: string;
  developer?: string;
  websiteUrl?: string;
  repositoryUrl?: string;
  prompts?: readonly string[];
  commands?: readonly PluginCommand[];
  mcpServers?: readonly PluginMcpServerSpec[];
  overviewDoc?: PluginOverviewDoc;
}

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
      lead: "Read, create, and edit your [Google Docs](https://docs.google.com) directly from TerminalX using local OS Keychain OAuth tokens.",
      skillsTable: [
        {
          skill: "gdocs",
          description:
            "Summarize design docs from their `docs.google.com` link, draft proposals and launch announcements into new documents, and append structured updates.",
        },
      ],
      mcpServerSummary:
        "- `google-workspace` (`stdio://terminalx/mcp-google`): Provides `gdocs_get`, `gdocs_create`, and `gdocs_append` backed by local Keychain OAuth.",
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
    version: "0.18.0",
    developer: "Google",
    websiteUrl: "https://developer.chrome.com/docs/devtools",
    repositoryUrl: "https://github.com/ChromeDevTools/chrome-devtools-mcp",
    prompts: [
      "Audit Largest Contentful Paint (LCP) on localhost:3000 and explain the bottleneck",
      "Check this page for accessibility issues, keyboard focus order, and color contrast",
      "Capture two heap snapshots and isolate the detached DOM node leak",
    ],
    commands: [
      { command: "/chrome-devtools", description: "Automate Chrome, inspect network requests, console logs, DOM state, and runtime performance.", tokens: 214 },
      { command: "/a11y-debugging", description: "Audit semantic HTML, ARIA labels, keyboard navigation, tap targets, and WCAG color contrast.", tokens: 182 },
      { command: "/debug-optimize-lcp", description: "Trace and optimize Largest Contentful Paint (LCP) and Core Web Vitals.", tokens: 196 },
      { command: "/cookie-debugging", description: "Inspect auth redirects, SameSite/Partitioned cookies, 401/403 headers, and consent banners.", tokens: 174 },
      { command: "/memory-leak-debugging", description: "Capture and diff JS heap snapshots to diagnose retained objects and memory growth.", tokens: 188 },
    ],
    mcpServers: [
      {
        name: "chrome-devtools",
        url: "npx -y chrome-devtools-mcp@latest",
        domain: "localhost",
        authBadge: "NONE",
        noSignInNeeded: true,
        tokens: 840,
        tools: [
          { name: "navigate_page", description: "Navigate the connected Chrome tab to a URL or reload.", tokens: 140 },
          { name: "take_snapshot", description: "Capture the live accessibility tree and element refs of the active page.", tokens: 160 },
          { name: "performance_start_trace", description: "Record a Chrome DevTools performance trace with Core Web Vitals.", tokens: 185 },
          { name: "list_network_requests", description: "Inspect network timings, status codes, headers, and failed requests.", tokens: 180 },
          { name: "list_console_messages", description: "Read browser console errors, warnings, and stack traces.", tokens: 175 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Chrome DevTools",
      lead: "Give your coding agent full browser debugging, performance profiling, accessibility auditing, and network inspection via [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp).",
      skillsTable: [
        { skill: "chrome-devtools", description: "Drive live Chrome tabs, inspect DOM/console/network, and reproduce UI bugs reliably." },
        { skill: "a11y-debugging", description: "Audit semantic landmarks, ARIA roles, focus states, and WCAG contrast against web.dev guidelines." },
        { skill: "debug-optimize-lcp", description: "Diagnose slow hero renders, render-blocking assets, and Largest Contentful Paint regressions." },
        { skill: "cookie-debugging", description: "Debug session expiration, `Set-Cookie` headers, `SameSite` warnings, and 401/403 auth flows." },
        { skill: "memory-leak-debugging", description: "Capture and compare V8 heap snapshots to pinpoint memory leaks in SPAs and Node apps." },
      ],
      mcpServerSummary:
        "- `chrome-devtools` (`npx -y chrome-devtools-mcp@latest`): Exposes live navigation, accessibility snapshots, performance traces, network inspection, and console logs.",
      prerequisites: [
        "1. Google Chrome (or Chromium) installed locally.",
        "2. Node.js 20+ for running `npx -y chrome-devtools-mcp@latest`.",
      ].join("\n"),
      examplePrompts: [
        "\"Trace `http://localhost:3000` and list what is delaying Largest Contentful Paint.\"",
        "\"Inspect failed network requests and console errors during checkout.\"",
        "\"Run an accessibility audit on the settings modal and fix missing focus states.\"",
      ],
      resources: [
        { label: "Chrome DevTools Documentation", url: "https://developer.chrome.com/docs/devtools", kind: "link" },
        { label: "GitHub Repository (ChromeDevTools/chrome-devtools-mcp)", url: "https://github.com/ChromeDevTools/chrome-devtools-mcp", kind: "github" },
      ],
    },
  },
  "android-cli": {
    version: "1.2.0",
    developer: "Google",
    websiteUrl: "https://developer.android.com/tools",
    prompts: [
      "Build the debug APK, install it on the running emulator, and tail crash logs",
      "Inspect Gradle dependency conflicts across app and feature modules",
      "Run Jetpack Compose instrumentation tests and summarize failures",
    ],
    commands: [
      { command: "/android-cli", description: "Build, install, debug, and test Android apps with Gradle, adb, logcat, and Android SDK tools.", tokens: 220 },
    ],
    overviewDoc: {
      heading: "Android CLI",
      lead: "Equip your agent with modern [Android](https://developer.android.com) development workflows covering Gradle builds, `adb`, emulator lifecycle, logcat diagnostics, and Jetpack Compose testing.",
      skillsTable: [
        { skill: "android-cli", description: "Manage Android SDK toolchains, Gradle tasks, device deployment via `adb`, and crash triage with `logcat`." },
      ],
      prerequisites: [
        "1. Android SDK & `adb` available on `PATH` (`ANDROID_HOME` configured).",
        "2. JDK 17+ for Gradle builds.",
      ].join("\n"),
      examplePrompts: [
        "\"Build `:app:assembleDebug` and deploy it to the active Android emulator.\"",
        "\"Filter `adb logcat` for fatal exceptions from `com.example.app`.\"",
      ],
      resources: [
        { label: "Android Developers Tools", url: "https://developer.android.com/tools", kind: "link" },
      ],
    },
  },
  firebase: {
    version: "1.4.2",
    developer: "Google",
    websiteUrl: "https://firebase.google.com/docs",
    repositoryUrl: "https://github.com/firebase/firebase-tools",
    prompts: [
      "Inspect my Firestore security rules and tighten public write access",
      "Set up Firebase App Hosting and Cloud Functions for this Next.js app",
      "Query recent Crashlytics errors and trace the top regression",
    ],
    commands: [
      { command: "/firebase", description: "Build, test, and deploy Firebase projects covering Firestore, Auth, Functions, Hosting, and App Hosting.", tokens: 232 },
    ],
    mcpServers: [
      {
        name: "firebase",
        url: "npx -y firebase-tools@latest experimental:mcp",
        domain: "firebase.googleapis.com",
        authBadge: "OAUTH",
        tokens: 720,
        tools: [
          { name: "firebase_list_projects", description: "List accessible Firebase projects and active project configuration.", tokens: 180 },
          { name: "firestore_query_collection", description: "Query Firestore collections and inspect document schemas.", tokens: 195 },
          { name: "firebase_get_security_rules", description: "Read and validate Firestore, Realtime Database, and Storage rules.", tokens: 175 },
          { name: "firebase_deploy", description: "Deploy hosting, functions, and rules to Firebase.", tokens: 170 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Firebase",
      lead: "Prototype, secure, and deploy full-stack apps with [Firebase](https://firebase.google.com) Auth, Firestore, Cloud Functions, Storage, and App Hosting.",
      skillsTable: [
        { skill: "firebase", description: "Author security rules, run local emulators, configure Auth/Firestore SDKs, and manage Firebase deployments." },
      ],
      mcpServerSummary:
        "- `firebase` (`npx -y firebase-tools@latest experimental:mcp`): Connects to Firebase projects, Firestore queries, security rules, and deployment workflows.",
      prerequisites: [
        "1. Install Firebase CLI: `npm install -g firebase-tools`",
        "2. Sign in with `firebase login`.",
      ].join("\n"),
      examplePrompts: [
        "\"Audit `firestore.rules` for unauthenticated read/write exposure.\"",
        "\"Scaffold a Firebase Cloud Function triggered on new user sign-up.\"",
      ],
      resources: [
        { label: "Firebase Documentation", url: "https://firebase.google.com/docs", kind: "link" },
        { label: "GitHub Repository (firebase/firebase-tools)", url: "https://github.com/firebase/firebase-tools", kind: "github" },
      ],
    },
  },
  "dart-flutter": {
    version: "1.1.0",
    developer: "Google",
    websiteUrl: "https://docs.flutter.dev",
    repositoryUrl: "https://github.com/dart-lang/ai",
    prompts: [
      "Inspect the live widget tree and fix the RenderFlex overflow on the checkout screen",
      "Run dart analyze and fix all deprecated Flutter 3.x API warnings",
      "Generate golden widget tests for our custom bottom sheet component",
    ],
    commands: [
      { command: "/flutter", description: "Develop, analyze, hot-reload, and debug Dart and Flutter apps across mobile, web, and desktop.", tokens: 224 },
    ],
    mcpServers: [
      {
        name: "dart",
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
      heading: "Dart and Flutter",
      lead: "Official skills and Dart MCP integration for building cross-platform apps with [Dart & Flutter](https://docs.flutter.dev).",
      skillsTable: [
        { skill: "flutter", description: "Widget architecture, state management, pub dependency resolution, hot reload, and layout debugging." },
      ],
      mcpServerSummary:
        "- `dart` (`dart mcp-server`): Provides `analyze_files`, `hot_reload`, `get_widget_tree`, and `run_tests` directly from the Dart SDK.",
      prerequisites: [
        "1. Flutter SDK 3.32+ / Dart 3.8+ on `PATH`.",
      ].join("\n"),
      examplePrompts: [
        "\"Inspect the widget tree and diagnose the layout overflow in `CheckoutPage`.\"",
        "\"Run `flutter test` and fix failing widget assertions.\"",
      ],
      resources: [
        { label: "Flutter Documentation", url: "https://docs.flutter.dev", kind: "link" },
        { label: "GitHub Repository (dart-lang/ai)", url: "https://github.com/dart-lang/ai", kind: "github" },
      ],
    },
  },
  "google-cloud-developer": {
    version: "1.3.0",
    developer: "Google",
    websiteUrl: "https://cloud.google.com/docs",
    prompts: [
      "Write a Cloud Run Dockerfile and service YAML with least-privilege IAM",
      "Validate my gcloud deployment commands before applying to production",
      "Diagnose 502 errors from Cloud Run logs and trace latency spikes",
    ],
    commands: [
      { command: "/gcloud", description: "Build, validate, and operate Google Cloud Run, GKE, Pub/Sub, BigQuery, and IAM resources.", tokens: 238 },
    ],
    mcpServers: [
      {
        name: "google-cloud-docs",
        url: "https://cloud.google.com/mcp",
        domain: "cloud.google.com",
        authBadge: "OAUTH",
        noSignInNeeded: true,
        tokens: 590,
        tools: [
          { name: "gcloud_search_docs", description: "Search official Google Cloud documentation and architecture guides.", tokens: 295 },
          { name: "gcloud_validate_command", description: "Validate gcloud CLI flags and IAM permissions before execution.", tokens: 295 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Google Cloud Developer",
      lead: "Author, validate, and troubleshoot [Google Cloud](https://cloud.google.com/docs) workloads with up-to-date `gcloud` patterns and docs lookup.",
      skillsTable: [
        { skill: "gcloud", description: "Cloud Run, GKE, Cloud SQL, Secret Manager, IAM least-privilege policies, and Terraform/gcloud best practices." },
      ],
      mcpServerSummary:
        "- `google-cloud-docs` (`https://cloud.google.com/mcp`): Live Google Cloud documentation search and command validation.",
      prerequisites: [
        "1. Install the Google Cloud CLI (`gcloud`) and authenticate via `gcloud auth login`.",
      ].join("\n"),
      examplePrompts: [
        "\"Create a Cloud Run deployment with Secret Manager bindings and min-instances=1.\"",
        "\"Check IAM roles required for GitHub Actions Workload Identity Federation.\"",
      ],
      resources: [
        { label: "Google Cloud Documentation", url: "https://cloud.google.com/docs", kind: "link" },
      ],
    },
  },
  "google-developer-knowledge": {
    version: "1.0.4",
    developer: "Google",
    websiteUrl: "https://developers.google.com",
    prompts: [
      "Search official Android, Chrome, and Firebase docs for WebAuthn passkey support",
      "Compare Cloud Run jobs vs Cloud Tasks in official Google Cloud guidance",
      "Retrieve the current Material 3 Expressive typography tokens",
    ],
    commands: [
      { command: "/dev-knowledge", description: "Search and retrieve authoritative documentation across Google Cloud, Gemini, Android, Chrome, and Web.", tokens: 190 },
    ],
    mcpServers: [
      {
        name: "google-dev-knowledge",
        url: "https://developer-knowledge.googleapis.com/mcp",
        domain: "developer-knowledge.googleapis.com",
        authBadge: "OAUTH",
        noSignInNeeded: true,
        tokens: 560,
        tools: [
          { name: "search_google_docs", description: "Search official documentation across Google developer platforms.", tokens: 280 },
          { name: "get_google_doc", description: "Retrieve full documentation page sections with citations.", tokens: 280 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Google Developer Knowledge",
      lead: "Unified documentation search across [Google Developers](https://developers.google.com), Google Cloud, Android, Chrome, Firebase, and Gemini.",
      skillsTable: [
        { skill: "dev-knowledge", description: "Retrieve authoritative Google developer docs and reference specs directly into agent context." },
      ],
      mcpServerSummary:
        "- `google-dev-knowledge` (`https://developer-knowledge.googleapis.com/mcp`): Provides `search_google_docs` and `get_google_doc`.",
      prerequisites: [
        "1. No sign-in required for public Google developer documentation.",
      ].join("\n"),
      examplePrompts: [
        "\"Find the current Web Push API guidance on `web.dev` and `developer.chrome.com`.\"",
        "\"Fetch the latest Android 16 foreground service restrictions.\"",
      ],
      resources: [
        { label: "Google for Developers", url: "https://developers.google.com", kind: "link" },
      ],
    },
  },
  "google-maps-platform": {
    version: "1.1.2",
    developer: "Google",
    websiteUrl: "https://developers.google.com/maps",
    prompts: [
      "Add Places API (New) autocomplete with session tokens to our address form",
      "Compute multi-stop route optimization using the Routes API",
      "Migrate legacy Maps JavaScript markers to AdvancedMarkerElement",
    ],
    commands: [
      { command: "/maps", description: "Integrate Google Maps JavaScript, Places (New), Routes, Geocoding, and Address Validation APIs.", tokens: 212 },
    ],
    overviewDoc: {
      heading: "Google Maps Platform",
      lead: "Build location-aware experiences with current [Google Maps Platform](https://developers.google.com/maps) SDKs and REST APIs.",
      skillsTable: [
        { skill: "maps", description: "Places API (New), Routes API, `AdvancedMarkerElement`, Geocoding, and API key restriction best practices." },
      ],
      prerequisites: [
        "1. Enable the required APIs in Google Cloud Console and set `GOOGLE_MAPS_API_KEY` with HTTP referrer / IP restrictions.",
      ].join("\n"),
      examplePrompts: [
        "\"Migrate `google.maps.Marker` calls to `AdvancedMarkerElement`.\"",
        "\"Implement Places API (New) nearby search with minimal field masks to cut billing cost.\"",
      ],
      resources: [
        { label: "Google Maps Platform Docs", url: "https://developers.google.com/maps", kind: "link" },
      ],
    },
  },

  // ── Design, Creative & Media ───────────────────────────────────────────────
  canva: {
    version: "1.2.0",
    developer: "Canva",
    websiteUrl: "https://www.canva.dev",
    prompts: [
      "Generate a launch deck in Canva using our saved brand colors and fonts",
      "Resize this social campaign banner for LinkedIn, X, and Instagram",
      "Audit my Canva presentation against our brand kit guidelines",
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
    overviewDoc: {
      heading: "Canva",
      lead: "Create, edit, resize, and export branded designs directly with [Canva](https://www.canva.dev) MCP.",
      skillsTable: [
        { skill: "canva", description: "Search brand templates, generate decks and social visuals, run brand checks, and export assets." },
      ],
      mcpServerSummary:
        "- `canva` (`https://mcp.canva.com/mcp`): Exposes `search_designs`, `create_design`, and `export_design`.",
      prerequisites: [
        "1. Configure and authorize the Canva MCP server in the **Accounts** tab.",
      ].join("\n"),
      resources: [
        { label: "Canva Developers", url: "https://www.canva.dev", kind: "link" },
      ],
    },
  },
  figma: {
    version: "1.6.0",
    developer: "Figma",
    websiteUrl: "https://help.figma.com/hc/en-us/articles/32132100833559",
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
    overviewDoc: {
      heading: "Figma",
      lead: "Turn [Figma](https://www.figma.com) frames, variables, and Code Connect mappings directly into production-ready UI components.",
      skillsTable: [
        { skill: "figma", description: "Inspect node geometry, extract design tokens, check Code Connect mappings, and compare live UI against Figma screenshots." },
      ],
      mcpServerSummary:
        "- `figma` (`https://mcp.figma.com/mcp`): Provides `get_design_context`, `get_variable_defs`, `get_code_connect_map`, and `get_screenshot`.",
      prerequisites: [
        "1. Click **Add** (or **Sign in** in the **Accounts** tab) to authorize Figma via OAuth.",
        "2. Copy any Figma frame link (`figma.com/design/...?node-id=...`) into chat.",
      ].join("\n"),
      resources: [
        { label: "Figma MCP Guide", url: "https://help.figma.com/hc/en-us/articles/32132100833559", kind: "link" },
      ],
    },
  },
  invideo: {
    version: "1.0.5",
    developer: "invideo",
    websiteUrl: "https://invideo.io",
    prompts: [
      "Create a 60-second product launch teaser video from our changelog",
      "Draft a narrated explainer script and generate scenes in invideo",
      "Produce a vertical 9:16 social cut of our feature demo",
    ],
    mcpServers: [
      {
        name: "invideo",
        url: "https://mcp.invideo.io/mcp",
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
      lead: "Script, generate, and iterate on AI-native marketing and explainer videos with [invideo](https://invideo.io).",
      skillsTable: [
        { skill: "invideo", description: "Turn release notes, docs, or briefs into storyboarded and rendered videos." },
      ],
      mcpServerSummary:
        "- `invideo` (`https://mcp.invideo.io/mcp`): Provides `generate_video` and `get_video_status`.",
      resources: [{ label: "invideo Website", url: "https://invideo.io", kind: "link" }],
    },
  },
  "kling-ai": {
    version: "1.1.0",
    developer: "Kling AI",
    websiteUrl: "https://klingai.com",
    prompts: [
      "Generate a hero product illustration using Kling Image 4.0",
      "Animate this static keyframe into a 5-second camera pan video",
      "Create consistent character variants across three aspect ratios",
    ],
    overviewDoc: {
      heading: "Kling AI",
      lead: "Generate and edit high-resolution images and cinematic video clips using [Kling AI](https://klingai.com) models.",
      skillsTable: [
        { skill: "kling-ai", description: "Image generation, inpainting, image-to-video motion control, and aspect-ratio adaptation workflows." },
      ],
      prerequisites: [
        "1. Set your `KLING_API_KEY` environment variable from the Kling AI developer portal.",
      ].join("\n"),
      resources: [{ label: "Kling AI Website", url: "https://klingai.com", kind: "link" }],
    },
  },
  mobbin: {
    version: "1.0.8",
    developer: "Mobbin",
    websiteUrl: "https://mobbin.com",
    prompts: [
      "Find top iOS onboarding flows with progressive permission prompts",
      "Compare pricing table patterns across leading SaaS web apps",
      "Collect checkout micro-interaction references for our mobile redesign",
    ],
    mcpServers: [
      {
        name: "mobbin",
        url: "https://mcp.mobbin.com/mcp",
        domain: "mcp.mobbin.com",
        authBadge: "OAUTH",
        tokens: 520,
        tools: [
          { name: "search_screens", description: "Search 600,000+ real iOS, Android, and Web UI screens by pattern or app.", tokens: 265 },
          { name: "get_flow", description: "Retrieve multi-step user flows and UX pattern annotations.", tokens: 255 },
        ],
      },
    ],
    overviewDoc: {
      heading: "Mobbin",
      lead: "Ground UI design and product flows in 600,000+ real-world app screens and patterns from [Mobbin](https://mobbin.com).",
      skillsTable: [
        { skill: "mobbin", description: "Search production UI patterns, onboarding flows, settings layouts, and component benchmarks." },
      ],
      mcpServerSummary:
        "- `mobbin` (`https://mcp.mobbin.com/mcp`): Exposes `search_screens` and `get_flow`.",
      resources: [{ label: "Mobbin Website", url: "https://mobbin.com", kind: "link" }],
    },
  },

  // ── Science ────────────────────────────────────────────────────────────────
  "science-overview": {
    version: "0.9.0",
    developer: "Google DeepMind",
    websiteUrl: "https://deepmind.google/science",
    prompts: [
      "Recommend which scientific plugins and databases fit my proteomics pipeline",
      "Set up a reproducible Python notebook for literature + structure analysis",
      "Summarize available bioinformatics and chemistry toolkits in this workspace",
    ],
    overviewDoc: {
      heading: "Science Overview",
      lead: "Discover curated scientific agent skills, open research databases, and interactive visualization workflows across biology, genomics, chemistry, and literature.",
      skillsTable: [
        { skill: "science", description: "Guide researchers to the right scientific plugins, datasets, and reproducible analysis pipelines." },
      ],
      resources: [{ label: "Google DeepMind Science", url: "https://deepmind.google/science", kind: "link" }],
    },
  },
  "scientific-literature": {
    version: "1.1.0",
    developer: "Google DeepMind",
    websiteUrl: "https://pubmed.ncbi.nlm.nih.gov",
    prompts: [
      "Synthesize recent 2025-2026 preprints on CRISPR prime editing efficiency",
      "Compare Phase II clinical trial endpoints for GLP-1 agonists with citations",
      "Build a structured evidence table from these five PDFs and DOIs",
    ],
    overviewDoc: {
      heading: "Scientific Literature",
      lead: "Search, synthesize, and critically review peer-reviewed papers, clinical trials, and preprints with verified DOI/PMID citations.",
      skillsTable: [
        { skill: "literature", description: "Literature triage across PubMed, Europe PMC, bioRxiv/medRxiv, and ClinicalTrials.gov with citation verification." },
      ],
      resources: [{ label: "PubMed", url: "https://pubmed.ncbi.nlm.nih.gov", kind: "link" }],
    },
  },
  "structural-biology": {
    version: "1.0.6",
    developer: "Google DeepMind",
    websiteUrl: "https://alphafold.ebi.ac.uk",
    prompts: [
      "Fetch the AlphaFold DB structure for UniProt P04637 and inspect low-pLDDT regions",
      "Compare active-site residues across two PDB chains in Python",
      "Annotate protein domains and binding pockets from this FASTA sequence",
    ],
    overviewDoc: {
      heading: "Structural Biology",
      lead: "Analyze protein sequences, 3D structures, confidence scores (`pLDDT` / `PAE`), and functional pathways using RCSB PDB, UniProt, and [AlphaFold DB](https://alphafold.ebi.ac.uk).",
      skillsTable: [
        { skill: "structural-biology", description: "Query UniProt/PDB/AlphaFold DB, parse mmCIF/PDB coordinates, and inspect conserved domains." },
      ],
      resources: [{ label: "AlphaFold Protein Structure Database", url: "https://alphafold.ebi.ac.uk", kind: "link" }],
    },
  },
  genomics: {
    version: "1.0.4",
    developer: "Google DeepMind",
    websiteUrl: "https://www.ncbi.nlm.nih.gov/genome",
    prompts: [
      "Annotate variant pathogenicity across ClinVar and gnomAD for this VCF slice",
      "Inspect regulatory motif impact around chr17:43094464",
      "Build a reproducible differential-expression QC script for RNA-seq counts",
    ],
    overviewDoc: {
      heading: "Genomics",
      lead: "Combine regulatory sequence analysis with major open genetics databases including Ensembl, ClinVar, gnomAD, and NCBI Gene.",
      skillsTable: [
        { skill: "genomics", description: "Variant interpretation, locus annotation, gene expression QC, and genomic interval pipelines." },
      ],
      resources: [{ label: "NCBI Genome", url: "https://www.ncbi.nlm.nih.gov/genome", kind: "link" }],
    },
  },
  chemistry: {
    version: "1.0.3",
    developer: "Google DeepMind",
    websiteUrl: "https://pubchem.ncbi.nlm.nih.gov",
    prompts: [
      "Compute RDKit physicochemical descriptors and Lipinski filters for these SMILES",
      "Check substructure similarity against PubChem compounds",
      "Standardize tautomers and validate reaction SMARTS in Python",
    ],
    overviewDoc: {
      heading: "Chemistry",
      lead: "Analyze small molecules, compute ADMET/physicochemical descriptors, validate SMILES/InChI, and explore reaction pathways with RDKit and [PubChem](https://pubchem.ncbi.nlm.nih.gov).",
      skillsTable: [
        { skill: "chemistry", description: "Molecular descriptor calculation, fingerprint similarity, PubChem lookup, and reaction validation." },
      ],
      resources: [{ label: "PubChem", url: "https://pubchem.ncbi.nlm.nih.gov", kind: "link" }],
    },
  },
  "mass-spectrometry": {
    version: "1.0.1",
    developer: "Google DeepMind",
    websiteUrl: "https://gnps.ucsd.edu",
    prompts: [
      "Parse this mzML file and summarize MS2 precursor distribution",
      "Match tandem fragmentation peaks against spectral libraries",
      "Build a reproducible peak-picking and retention-time alignment script",
    ],
    overviewDoc: {
      heading: "Mass Spectrometry",
      lead: "Process tandem mass spectrometry (`MS/MS`) spectra, inspect `mzML`/`MGF` datasets, and annotate molecular fragments.",
      skillsTable: [
        { skill: "mass-spec", description: "Spectral parsing, precursor/fragment matching, retention-time QC, and metabolomics/proteomics workflows." },
      ],
      resources: [{ label: "GNPS Mass Spectrometry", url: "https://gnps.ucsd.edu", kind: "link" }],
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
