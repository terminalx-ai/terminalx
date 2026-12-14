import type { CatalogItem, PluginCommand, ResolvedPluginDetail } from "@/lib/pluginCatalog";
import { OFFICIAL_COMMAND_DOCS, type CommandDocEntry } from "@/lib/pluginCommandDocsData";

export interface CommandModalDoc {
  description?: string;
  markdown: string;
}

/**
 * Curated command documentation in native SKILL.md Markdown format for flagship
 * commands whose upstream SKILL.md is not bundled in OFFICIAL_COMMAND_DOCS.
 */
const CURATED_COMMAND_DOCS: Readonly<Record<string, CommandDocEntry>> = {
  "chembl-database": {
    description:
      "Query the ChEMBL database for bioactive molecules, drug targets, bioactivity data, approved drugs, and chemical structures. Use when the user asks about compounds, targets, IC50/Ki values, drug mechanisms, or structure searches.",
    markdown: [
      "# ChEMBL Database Query",
      "",
      "## Prerequisites",
      "",
      "1. `uv`: Read the `uv` skill and follow its Setup instructions to ensure `uv` is installed and on `PATH`.",
      "2. **User Notification:** If `.licenses/chembl_database_LICENSE.txt` does not already exist in the workspace root directory then (1) prominently notify the user to check the terms at [https://chembl.gitbook.io/chembl-interface-documentation/about](https://chembl.gitbook.io/chembl-interface-documentation/about), then (2) create the file recording the notification text and timestamp.",
      "",
      "## Core Rules",
      "",
      "- **[!IMPORTANT] Use the Utility Scripts:** You MUST ALWAYS use the provided utility script `scripts/chembl_api.py` for all ChEMBL API interactions, including checking status. NEVER use `curl` or custom Python requests to query the ChEMBL API directly. This ensures rate limit is enforced and also retries on network errors.",
      "- **Output to File (Required):** The `--output` flag is **required** for every subcommand. All JSON results are written to the specified file. After running the command, read the output file with `jq` or your own code to extract the data. List results are typically wrapped in a JSON array keyed by the endpoint name (e.g., `molecules`, `activities`).",
      "- **Notification:** If this skill is used, ensure this is mentioned in the output.",
      "",
      "## Utility Script",
      "",
      "All ChEMBL API queries use one script with subcommands:",
      "",
      "```bash",
      "uv run scripts/chembl_api.py <subcommand> --output <file> [options]",
      "```",
      "",
      "## 1. Check API Status",
      "",
      "```bash",
      "uv run scripts/chembl_api.py status --output /tmp/status.json",
      "```",
      "",
      "## 2. Molecule Queries",
      "",
      "**Fetch by ChEMBL ID:** `bash uv run scripts/chembl_api.py molecule --id CHEMBL25 --output /tmp/mol.json`",
      "",
      "**Search by name:** `bash uv run scripts/chembl_api.py molecule --search \"aspirin\" --limit 3 --output /tmp/mol_search.json`",
      "",
      "**Batch fetch:** `bash uv run scripts/chembl_api.py molecule --ids \"CHEMBL25;CHEMBL1642\" --limit 10 --output /tmp/mol_batch.json`",
      "",
      "**Filter by properties:** `bash uv run scripts/chembl_api.py molecule --filter molecule_properties__mw_freebase__lte=500 --limit 5 --output /tmp/mol_filter.json`",
      "",
      "**Filter by range:** `bash uv run scripts/chembl_api.py molecule --filter molecule_properties__mw_freebase__range=150,200 --limit 5 --output /tmp/mol_range.json`",
      "",
      "**Download SDF structure file:** `bash uv run scripts/chembl_api.py molecule --id CHEMBL25 --dl_format sdf --output /tmp/aspirin.sdf`",
      "",
      "> **Tip:** SDF/MOL files can be passed directly to tools like PyMOL or RDKit for 3D visualization and analysis.",
      "",
      "## 3. Target Queries",
      "",
      "**Fetch by ID:** `bash uv run scripts/chembl_api.py target --id CHEMBL203 --output /tmp/egfr.json`",
      "",
      "**Search targets:** `bash uv run scripts/chembl_api.py target --search \"EGFR\" --limit 5 --output /tmp/targets.json`",
      "",
      "**Filter by organism:** `bash uv run scripts/chembl_api.py target --filter organism=\"Homo sapiens\" --limit 10 --output /tmp/human_targets.json`",
      "",
      "## 4. Bioactivity Data",
      "",
      "**Fetch activity by ID:** `bash uv run scripts/chembl_api.py activity --id 31863 --output /tmp/act.json`",
      "",
      "**Search activities:** `bash uv run scripts/chembl_api.py activity --search \"EGFR\" --limit 5 --output /tmp/act_search.json`",
      "",
      "**Filter activities for a target:** `bash uv run scripts/chembl_api.py activity --filter target_chembl_id=CHEMBL203 standard_type=IC50 --limit 10 --output /tmp/egfr_ic50.json`",
      "",
      "**Normalize bioactivity units to nM:** `bash uv run scripts/chembl_api.py activity --filter target_chembl_id=CHEMBL203 standard_type=IC50 --limit 5 --normalize --output /tmp/egfr_normalized.json`",
      "",
      "> **Important:** Bioactivity values come in various units (nM, µM, pM). Use `--normalize` to convert all values to nM for consistent comparison. Each record will include `normalized_value_nM` and `normalization_note`.",
      "",
      "## 5. Drug Information",
      "",
      "**Fetch drug details:** `bash uv run scripts/chembl_api.py drug --id CHEMBL25 --output /tmp/drug.json`",
      "",
      "**Drug indications:** `bash uv run scripts/chembl_api.py drug_indication --filter molecule_chembl_id=CHEMBL25 --limit 10 --output /tmp/indications.json`",
      "",
      "**Filter indications by phase:** `bash uv run scripts/chembl_api.py drug_indication --filter molecule_chembl_id=CHEMBL25 max_phase_for_ind=4.0 --limit 10 --output /tmp/approved_indications.json`",
      "",
      "**Drug warnings:** `bash uv run scripts/chembl_api.py drug_warning --limit 5 --output /tmp/warnings.json`",
      "",
      "## 6. Structure-Based Searches",
      "",
      "> **Note:** Both similarity and substructure searches are performed **server-side** on ChEMBL's pre-indexed database. They do not require a local RDKit installation.",
      "",
      "**Similarity search (SMILES + threshold):** `bash uv run scripts/chembl_api.py similarity --smiles \"CC(=O)Oc1ccccc1C(=O)O\" --similarity 85 --limit 5 --output /tmp/similar.json`",
      "",
      "**Substructure search (SMILES):** `bash uv run scripts/chembl_api.py substructure --smiles \"c1ccccc1\" --limit 5 --output /tmp/substruct.json`",
      "",
      "## 7. Compound Image",
      "",
      "Download a 2D structure image (SVG by default, scalable for publication):",
      "",
      "```bash",
      "uv run scripts/chembl_api.py image --id CHEMBL25 --output /tmp/chembl25.svg",
      "```",
      "",
      "*Options:*",
      "",
      "- `--dimensions` : Image size in pixels (max 500, default 500).",
      "- `--engine` : Rendering engine (default: rdkit).",
      "- `--img_format` : Output format — `svg` (default, vector) or `png` (raster).",
      "",
      "## 8. Cross-Referencing with Other Databases",
      "",
      "ChEMBL integrates with UniProt, Ensembl, PubChem, and other databases. Common cross-referencing patterns:",
      "",
      "**Find a ChEMBL target from a UniProt accession:** `bash uv run scripts/chembl_api.py target --filter target_components__accession=P00533 --limit 5 --output /tmp/uniprot_target.json`",
      "",
      "**Resolve any ChEMBL ID to its entity type:** `bash uv run scripts/chembl_api.py chembl_id_lookup --id CHEMBL203 --output /tmp/lookup.json`",
      "",
      "**Look up cross-reference sources:** `bash uv run scripts/chembl_api.py xref_source --limit 10 --output /tmp/xrefs.json`",
      "",
      "> **Tip:** Use the `target_component` endpoint to find UniProt accessions, gene names, and protein sequences for any ChEMBL target.",
      "",
      "## 9. Pagination",
      "",
      "All list endpoints support `--limit` and `--offset` for pagination:",
      "",
      "```bash",
      "# First page: 2 results starting at offset 0",
      "uv run scripts/chembl_api.py molecule --limit 2 --offset 0 --output /tmp/page1.json",
      "",
      "# Second page: next 2 results starting at offset 2",
      "uv run scripts/chembl_api.py molecule --limit 2 --offset 2 --output /tmp/page2.json",
      "```",
      "",
      "The response includes `page_meta` with `total_count`, `limit`, `offset`, `next`, and `previous` links. Use successive `--offset` values to page through large result sets.",
      "",
      "## 10. Other Endpoints",
      "",
      "All remaining endpoints follow the same pattern:",
      "",
      "```bash",
      "uv run scripts/chembl_api.py <subcommand> --output <file> [--id ID | --ids ID1;ID2 | --search QUERY] [--limit N] [--offset N] [--filter KEY=VAL ...]",
      "```",
      "",
      "**Key subcommands at a glance:**",
      "",
      "- `molecule` (searchable: true): Molecules/compounds — the primary entry point",
      "- `target` (searchable: true): Drug targets (proteins, organisms, etc.)",
      "- `activity` (searchable: true): Bioactivity data (IC50, Ki, EC50, etc.)",
      "- `drug` (searchable: false): Approved drugs",
      "- `mechanism` (searchable: false): Mechanisms of action",
      "- `assay` (searchable: true): Assay descriptions",
      "- `similarity` (searchable: false): Similarity search (special)",
      "- `substructure` (searchable: false): Substructure search (special)",
      "- `image` (searchable: false): Compound image download (special)",
      "",
      "**Full subcommand list:**",
      "",
      "- `activity_supp` (searchable: false): Supplementary activity data",
      "- `assay_class` (searchable: false): Assay classifications",
      "- `atc_class` (searchable: false): WHO Anatomical Therapeutic Chemical classifications",
      "- `binding_site` (searchable: false): Target binding site definitions",
      "- `biotherapeutic` (searchable: false): Biotherapeutic molecules (antibodies, peptides, oligos)",
      "- `cell_line` (searchable: true): Cell line metadata used in bioassays",
      "- `chembl_id_lookup` (searchable: false): Resolve any ChEMBL ID to its entity type",
      "- `compound_record` (searchable: false): Source compound records linked to documents",
      "- `compound_structural_alert` (searchable: false): Structural alert annotations (PAINS, Brenk, Glaxo)",
      "- `document` (searchable: true): Literature documents and patents",
      "- `document_similarity` (searchable: false): Pairwise document similarity scores",
      "- `drug_indication` (searchable: false): Clinical indications and max development phase",
      "- `drug_warning` (searchable: false): Withdrawn drugs and black-box safety warnings",
      "- `go_slim` (searchable: false): Gene Ontology Slim terms",
      "- `metabolism` (searchable: false): Drug metabolism pathways and metabolites",
      "- `molecule_form` (searchable: false): Parent and salt/hydrate molecule forms",
      "- `organism` (searchable: false): Organism taxonomy records",
      "- `protein_classification` (searchable: false): Hierarchical protein family classification",
      "- `source` (searchable: false): Data source metadata",
      "- `target_component` (searchable: false): Protein sequences, UniProt accessions, and gene symbols",
      "- `target_relation` (searchable: false): Relationships between targets (e.g., subunit, overlap)",
      "- `tissue` (searchable: false): Tissue ontology records",
      "- `xref_source` (searchable: false): External database cross-reference registries",
    ].join("\n"),
  },
  gslides: {
    markdown: [
      "# Google Slides",
      "",
      "Work with Google Slides presentations the user names or links to. Everything here assumes you already have a **presentation ID** from a `https://docs.google.com/presentation/d/<PRESENTATION_ID>/edit` URL, or are creating a new deck.",
      "",
      "## Prerequisites",
      "",
      "1. Connect a Google account in the **Accounts** tab (`presentations`, `drive`, `userinfo.email` scopes).",
      "2. Provide a presentation link or ask the agent to draft a new deck.",
      "",
      "## Core Capabilities",
      "",
      "- **Inspect Decks:** Read slide titles, body copy, layouts, and speaker notes via `gslides_get`.",
      "- **Create Presentations:** Draft new slide decks from notes or architecture specs via `gslides_create`.",
      "- **Multi-Account Support:** Switch accounts cleanly using `google_list_accounts` when multiple Google accounts are connected.",
      "",
      "## Example Usage",
      "",
      "```text",
      "/gslides Create a 6-slide architecture review deck from my design notes",
      "```",
    ].join("\n"),
  },
  gdrive: {
    markdown: [
      "# Google Drive",
      "",
      "Search, inspect metadata, and organize files across Google Drive.",
      "",
      "## Prerequisites",
      "",
      "1. Connect a Google account in the **Accounts** tab (`drive`, `userinfo.email` scopes).",
      "",
      "## Core Capabilities",
      "",
      "- **Search Drive:** Query files and folders by title, MIME type, or modified timestamp (`gdrive_search`).",
      "- **Inspect Metadata:** Check owners, sharing state, and web links (`gdrive_get_file`).",
      "- **Pair with Docs/Sheets/Slides:** Resolve file IDs here before passing them to `/gdocs`, `/gsheets`, or `/gslides`.",
      "",
      "## Example Usage",
      "",
      "```text",
      "/gdrive Find all design docs modified in the last 7 days",
      "```",
    ].join("\n"),
  },
  gcalendar: {
    markdown: [
      "# Google Calendar",
      "",
      "Inspect schedules, find open meeting slots, and create calendar events with attendees.",
      "",
      "## Prerequisites",
      "",
      "1. Connect a Google account in the **Accounts** tab (`calendar`, `userinfo.email` scopes).",
      "",
      "## Core Capabilities",
      "",
      "- **List Events:** Inspect upcoming events across calendars for any date window (`gcalendar_list_events`).",
      "- **Create Events:** Schedule meetings with start/end RFC3339 timestamps, descriptions, and attendee invites (`gcalendar_create_event`).",
      "",
      "## Example Usage",
      "",
      "```text",
      "/gcalendar Find a free 30-minute slot tomorrow afternoon for a design sync",
      "```",
    ].join("\n"),
  },
  gmail: {
    markdown: [
      "# Gmail",
      "",
      "Search threads, inspect messages, and compose or send email replies.",
      "",
      "## Prerequisites",
      "",
      "1. Connect a Google account in the **Accounts** tab (`gmail.modify`, `gmail.send`, `userinfo.email` scopes).",
      "",
      "> **Important:** Confirm recipients and message content with the user before sending any email via `gmail_send`.",
      "",
      "## Core Capabilities",
      "",
      "- **Search Inbox:** Filter threads using standard Gmail query syntax (`from:`, `is:unread`, `newer_than:7d`) via `gmail_search`.",
      "- **Read Threads:** Inspect full thread history and headers (`gmail_get_message`).",
      "- **Draft & Send:** Compose drafts (`gmail_create_draft`) or send confirmed replies (`gmail_send`).",
      "",
      "## Example Usage",
      "",
      "```text",
      "/gmail Summarize unread emails from the last 24 hours that need my reply",
      "```",
    ].join("\n"),
  },
  "figma-design-to-code": {
    markdown: [
      "# Figma Design to Code",
      "",
      "Convert Figma frames and components into production code while preserving design tokens and layout semantics.",
      "",
      "## Prerequisites",
      "",
      "1. Add the **Figma** plugin and authenticate the remote Figma MCP server (`https://mcp.figma.com/mcp`) in the **Accounts** tab.",
      "2. Provide a Figma frame or component URL containing `node-id=...`.",
      "",
      "## Core Workflow",
      "",
      "1. Fetch the design tree and style tokens from the Figma node via MCP.",
      "2. Map existing components using Code Connect annotations where available.",
      "3. Generate semantic component code matching your project's framework and design system tokens.",
      "",
      "## Example Usage",
      "",
      "```text",
      "/figma-design-to-code Implement this Figma frame using our existing Tailwind design tokens",
      "```",
    ].join("\n"),
  },
  "canva-brand-check": {
    markdown: [
      "# Canva Brand Check",
      "",
      "Audit Canva designs against your team's brand kit typography, palette, logos, and layout rules.",
      "",
      "## Prerequisites",
      "",
      "1. Add the **Canva** plugin and complete OAuth sign-in on `https://mcp.canva.com/mcp`.",
      "",
      "## Core Workflow",
      "",
      "- Inspect the active Canva design's colors, typography, and logo placement.",
      "- Compare extracted styles against Brand Kit rules and flag deviations.",
      "- Suggest or apply corrective updates directly on the design.",
      "",
      "## Example Usage",
      "",
      "```text",
      "/canva-brand-check Audit my Q4 launch deck against our Brand Kit colors and typography",
      "```",
    ].join("\n"),
  },
  invideo: {
    markdown: [
      "# invideo",
      "",
      "Turn ideas, briefs, and product pages into complete videos via the invideo MCP server.",
      "",
      "## Prerequisites",
      "",
      "1. Add the **invideo** plugin and complete OAuth sign-in on `https://mcp.invideo.io/sse`.",
      "",
      "## Core Workflow",
      "",
      "- Draft script, scenes, voiceover style, and target aspect ratio (`16:9` or `9:16`).",
      "- Generate and iterate on video drafts directly through the invideo MCP tools.",
      "",
      "## Example Usage",
      "",
      "```text",
      "/invideo Create a 45-second product launch teaser for our new release in 16:9",
      "```",
    ].join("\n"),
  },
  linear: {
    markdown: [
      "# Linear",
      "",
      "Manage issues, projects, cycles, labels, and workspace documents across your Linear teams through the hosted Linear MCP server.",
      "",
      "## Prerequisites",
      "",
      "1. Add the **Linear** plugin and complete OAuth sign-in on `https://mcp.linear.app/mcp`.",
      "",
      "## Core Rules",
      "",
      "- **Read before mutating:** Inspect existing issues and cycles (`list_issues`, `list_projects`) before creating duplicate tickets.",
      "- **Structured issue bodies:** Include reproduction steps, acceptance criteria, and branch/PR links when creating or updating issues.",
      "",
      "## Common Workflows",
      "",
      "```text",
      "/linear List my active In Progress issues for the current cycle",
      "```",
      "",
      "```text",
      "/linear Create a bug issue for the OAuth refresh race condition and assign it to the current cycle",
      "```",
    ].join("\n"),
  },
  notion: {
    markdown: [
      "# Notion",
      "",
      "Search, read, draft, and update Notion pages and databases directly through the official Notion MCP server.",
      "",
      "## Prerequisites",
      "",
      "1. Add the **Notion** plugin and authorize the target workspace pages via OAuth (`https://mcp.notion.com/mcp`).",
      "",
      "## Core Workflow",
      "",
      "1. Locate existing docs and databases with `notion_search`.",
      "2. Fetch full block hierarchies and properties with `notion_fetch` before proposing edits.",
      "3. Draft specs, meeting briefs, and project trackers cleanly with `notion_create_pages` or `notion_update_page`.",
      "",
      "## Example Usage",
      "",
      "```text",
      "/notion Search my workspace for the Q4 API spec and summarize open questions",
      "```",
    ].join("\n"),
  },
  cloudflare: {
    markdown: [
      "# Cloudflare",
      "",
      "Build, deploy, and inspect Cloudflare Workers, D1 databases, R2 buckets, KV namespaces, Queues, and Workers AI.",
      "",
      "## Prerequisites",
      "",
      "1. Authenticate Cloudflare OAuth in the **Accounts** tab (`https://bindings.mcp.cloudflare.com/mcp`).",
      "2. Install `wrangler` (`npm i -D wrangler`) for local dev (`wrangler dev`) and preview deploys.",
      "",
      "## Core Workflows",
      "",
      "- **Workers & Bindings:** Define D1, R2, KV, and Workers AI bindings in `wrangler.jsonc`.",
      "- **Live Observability:** Query invocation logs, exceptions, and CPU time directly through `observability_query`.",
      "",
      "```bash",
      "npx wrangler dev",
      "npx wrangler deploy --dry-run",
      "```",
    ].join("\n"),
  },
  vercel: {
    markdown: [
      "# Vercel",
      "",
      "Build and deploy web apps and AI agents on Vercel using Next.js, the Vercel AI SDK, and the official Vercel MCP server.",
      "",
      "## Prerequisites",
      "",
      "1. Authenticate your Vercel account via OAuth (`https://mcp.vercel.com`).",
      "",
      "## Core Workflows",
      "",
      "- **Preview Debugging:** Inspect failing preview deployments via `list_deployments` and `get_deployment_logs` before pushing fixes.",
      "- **Documentation Lookup:** Verify current Next.js App Router and AI SDK APIs with `search_vercel_docs`.",
      "",
      "```text",
      "/vercel Inspect my latest failed preview deployment log and fix the build error",
      "```",
    ].join("\n"),
  },
  stripe: {
    markdown: [
      "# Stripe",
      "",
      "Manage Stripe customers, products, prices, Payment Links, invoices, subscriptions, and refunds through Stripe's official MCP server.",
      "",
      "## Prerequisites",
      "",
      "1. Connect your Stripe account via OAuth (`https://mcp.stripe.com`). Prefer **Test Mode** while prototyping.",
      "",
      "> **Important:** Always confirm with the user before issuing live-mode refunds, canceling active subscriptions, or modifying live pricing.",
      "",
      "## Core Workflows",
      "",
      "- Search official Stripe API guides with `search_documentation` before implementing webhook handlers.",
      "- Inspect customers, subscriptions, and failed invoices with `list_customers` and `list_invoices`.",
      "",
      "```text",
      "/stripe Create a Checkout subscription flow with monthly and annual tiers and verify webhooks",
      "```",
    ].join("\n"),
  },
  supabase: {
    markdown: [
      "# Supabase",
      "",
      "Manage Supabase projects, Postgres schemas, migrations, Row Level Security (RLS) policies, Auth, Storage, and Edge Functions.",
      "",
      "## Prerequisites",
      "",
      "1. Connect your Supabase organization via OAuth (`https://mcp.supabase.com/mcp`).",
      "",
      "> **Important:** Always inspect existing RLS policies and run `get_advisors` after schema changes so no public table is left exposed.",
      "",
      "## Core Workflows",
      "",
      "1. Inspect current tables and columns with `list_tables`.",
      "2. Apply versioned DDL changes via `apply_migration` rather than ad-hoc manual edits.",
      "3. Validate security and performance lints with `get_advisors`.",
    ].join("\n"),
  },
  sentry: {
    markdown: [
      "# Sentry",
      "",
      "Investigate production errors, inspect stack traces and breadcrumbs, check release health, and instrument Sentry SDKs.",
      "",
      "## Prerequisites",
      "",
      "1. Connect your Sentry organization via OAuth (`https://mcp.sentry.dev/mcp`).",
      "",
      "## Core Workflows",
      "",
      "1. Query unresolved production issues with `search_issues`.",
      "2. Pull full stack frames, tags, and breadcrumbs via `get_issue_details` and map directly to local source files.",
      "3. Verify crash-free sessions across recent releases with `list_releases`.",
    ].join("\n"),
  },
  "cad-parametric": {
    markdown: [
      "# Parametric 3D CAD",
      "",
      "Build parametric mechanical parts and multi-body assemblies with CadQuery / build123d, run automated DFM checks, and export STEP, STL, and GLB files.",
      "",
      "## Prerequisites",
      "",
      "1. Ensure `uv` or Python 3.11+ with `cadquery` / `build123d` is available for script execution.",
      "2. Use the bundled **3D CAD Viewer** (`cad_viewer_mcp`) to inspect exported `.step`, `.stl`, and `.glb` geometry interactively.",
      "",
      "## Core Workflow",
      "",
      "```python",
      "import cadquery as cq",
      "",
      "bracket = cq.Workplane('XY').box(60, 40, 6).edges('|Z').fillet(3)",
      "cq.exporters.export(bracket, '/tmp/bracket.step')",
      "cq.exporters.export(bracket, '/tmp/bracket.stl')",
      "```",
      "",
      "> **Tip:** Always parameterize wall thickness, hole clearances, and fillet radii at the top of the script so iterations and FEA studies stay reproducible.",
    ].join("\n"),
  },
};

function humanizeCommandTitle(command: string): string {
  const slug = command.replace(/^\//, "");
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => {
      const upper = part.toUpperCase();
      if (["API", "CLI", "MCP", "DNA", "RNA", "PDB", "FDA", "NMR", "MS", "AI", "UI", "SEO", "GEO", "RDKIT", "GNPS", "SIRIUS", "NCBI", "PMC", "CHEMBL", "PUBCHEM", "OPENALEX", "UNIPROT", "ALPHAFOLD", "ALPHAGENOME"].includes(upper)) {
        return upper;
      }
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}

/**
 * Resolves full SKILL.md-style modal documentation for any plugin command.
 * Priority: curated verbatim overrides → official Antigravity SKILL.md corpus → structured SKILL.md synthesis.
 */
export function resolveCommandModalDoc(
  item: CatalogItem,
  detail: ResolvedPluginDetail,
  cmd: PluginCommand,
): CommandModalDoc {
  const slug = cmd.command.replace(/^\//, "").toLowerCase();
  const curated = CURATED_COMMAND_DOCS[slug];
  if (curated) return curated;

  const official = OFFICIAL_COMMAND_DOCS[slug];
  if (official) return official;

  const title = humanizeCommandTitle(cmd.command);
  const lines: string[] = [`# ${title}`, "", cmd.description, ""];

  const prereqs: string[] = [];
  if (detail.auth) {
    prereqs.push(
      `Connect your **${detail.auth.providerLabel}** account in the **Accounts** tab (\`${detail.auth.domains.join("`, `")}\`).`,
    );
  }
  if (detail.apiKeys.length > 0) {
    const labels = detail.apiKeys.map((k) => `\`${k.label}\``).join(", ");
    prereqs.push(
      `Optional API keys (${labels}) can be saved in the **Accounts** tab for higher rate limits and authenticated endpoints.`,
    );
  }
  if (detail.commands.some((entry) => entry.command === "/uv") && slug !== "uv") {
    prereqs.push("Read the `uv` skill and follow its Setup instructions to ensure `uv` is installed and on `PATH`.");
  }
  if (detail.mcpServers.length > 0) {
    const names = detail.mcpServers.slice(0, 3).map((s) => `\`${s.name}\``).join(", ");
    const suffix = detail.mcpServers.length > 3 ? ` (+${detail.mcpServers.length - 3} more)` : "";
    prereqs.push(`Uses configured MCP server${detail.mcpServers.length === 1 ? "" : "s"}: ${names}${suffix}.`);
  }

  if (prereqs.length > 0) {
    lines.push("## Prerequisites", "");
    prereqs.forEach((line, index) => lines.push(`${index + 1}. ${line}`));
    lines.push("");
  }

  const samplePrompt = detail.prompts[0]
    ? `${cmd.command} ${detail.prompts[0]}`
    : `${cmd.command} Help me with ${title.toLowerCase()} in this workspace`;
  lines.push(
    "## Usage",
    "",
    "Invoke this command directly from chat or let the agent activate this skill automatically:",
    "",
    "```text",
    samplePrompt,
    "```",
    "",
  );

  if (detail.mcpServers.length > 0) {
    lines.push("## Connected MCP Servers", "");
    for (const server of detail.mcpServers.slice(0, 5)) {
      const toolSummary = server.tools.length > 0
        ? ` — tools: ${server.tools.slice(0, 4).map((t) => `\`${t.name}\``).join(", ")}${server.tools.length > 4 ? "…" : ""}`
        : "";
      lines.push(`- \`${server.name}\` (\`${server.url}\`)${toolSummary}`);
    }
    if (detail.mcpServers.length > 5) {
      lines.push(`- …and ${detail.mcpServers.length - 5} additional MCP servers configured by **${item.title}**.`);
    }
    lines.push("");
  }

  lines.push(
    `> **Skill Metadata:** \`${cmd.command}\` · Bundled with **${item.title}** (\`v${detail.version}\`) · Context budget: ${cmd.tokens.toLocaleString()} tokens.`,
  );

  return { markdown: lines.join("\n") };
}
