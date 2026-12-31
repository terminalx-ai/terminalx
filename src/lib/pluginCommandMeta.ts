/**
 * Lightweight slash-command metadata index for Marketplace plugins.
 *
 * Kept separate from `pluginCatalog.ts` so boot-path composer views can
 * recognize plugin slash commands and resolve their brand icon without
 * statically pulling in the full catalog, enrichment copy, and docs.
 * `src/lib/pluginCommandMeta.test.ts` asserts this table stays in sync
 * with `pluginCatalog.ts`.
 */

export interface PluginCommandMeta {
  readonly name: string;
  readonly icon: string;
  readonly tint: string;
}

type PluginCommandTuple = readonly [name: string, icon: string, tint: string, commands: readonly string[]];

const PLUGIN_COMMAND_TUPLES: readonly PluginCommandTuple[] = [
  ["google-docs","FileText","text-[#4285f4]",["google-docs","gdocs"]],
  ["google-sheets","Sheet","text-[#34a853]",["google-sheets","gsheets"]],
  ["google-slides","Presentation","text-[#fbbc04]",["google-slides","gslides"]],
  ["google-drive","HardDrive","text-[#4285f4]",["google-drive","gdrive"]],
  ["google-calendar","CalendarDays","text-[#4285f4]",["google-calendar","gcalendar"]],
  ["gmail","Mail","text-[#ea4335]",["gmail"]],
  ["gemini-api","Sparkles","text-[#4285f4]",["gemini-api","gemini-api-cli","gemini-api-dev","gemini-live-api-dev","gemini-omni-flash-api","genie-4-live-world"]],
  ["chrome-devtools","Monitor","text-[#4285f4]",["chrome-devtools","a11y-debugging","cookie-debugging","debug-optimize-lcp","inspect-in-devtools","memory-leak-debugging","troubleshooting"]],
  ["android-cli","Smartphone","text-[#3ddc84]",["android-cli","android-device-hub","compose-preview"]],
  ["firebase","Flame","text-[#ffca28]",["firebase","extension-to-functions-codebase","firebase-ai-logic-basics","firebase-app-hosting-basics","firebase-auth-basics","firebase-basics","firebase-crashlytics","firebase-data-connect","firebase-firestore","firebase-hosting-basics","firebase-remote-config-basics","firebase-security-rules-auditor","firestore-rules-creation","xcode-project-setup"]],
  ["robotics","Boxes","text-[#4285f4]",["robotics","blender-creation","fr3-duo-control","i2rt-yam-bringup","i2rt-yam-ik","iteration","motion-planning","mujoco-accelerated","mujoco-audit","mujoco-gui","mujoco-parity","mujoco-playground","mujoco-playground-rl","mujoco-python","mujoco-rendering","mujoco-showcase-shot","mujoco-spec-editing","mujoco-studio","mujoco-studio-sidecar","pick-and-place","rgb-object-localization","share-example","sim2real-gauntlet","sim2real-iteration","so101-bringup","visual-servoing","workspace-calibration"]],
  ["google-antigravity-sdk","Sparkles","text-[#4285f4]",["google-antigravity-sdk"]],
  ["google-developer-knowledge","BookOpen","text-[#34a853]",["google-developer-knowledge","retrieving-developer-knowledge"]],
  ["modern-web-guidance","Globe","text-[#4285f4]",["modern-web-guidance","chrome-extensions"]],
  ["google-maps-platform","MapPin","text-[#ea4335]",["google-maps-platform"]],
  ["dart-flutter","Layers","text-[#42a5f5]",["dart-flutter","dart-add-unit-test","dart-build-cli-app","dart-collect-coverage","dart-fix-runtime-errors","dart-generate-test-mocks","dart-migrate-to-checks-package","dart-resolve-package-conflicts","dart-run-static-analysis","dart-setup-ffi-assets","dart-use-doc-examples","dart-use-ffigen","dart-use-path-package","dart-use-pattern-matching","dart-use-primary-constructors","dart-write-documentation","flutter-add-integration-test","flutter-add-widget-preview","flutter-add-widget-test","flutter-apply-architecture-best-practices","flutter-build-responsive-layout","flutter-fix-layout-issues","flutter-implement-json-serialization","flutter-setup-declarative-routing","flutter-setup-localization","flutter-use-http-package"]],
  ["data-agent-kit","Database","text-[#4285f4]",["data-agent-kit","accidental-data-loss-prevention","bigquery-ai-ml","bigquery-bigframes","bigquery-data-transfer-service","bigquery-graph-author","bigquery-graph-query","bigquery-observability","bigquery-optimization","bigquery-troubleshooting","bigtable-basics","building-data-apps","cloud-databases-onboarding","curate-context","dak-setup","data-autocleaning","dataform-bigquery","dbt-bigquery","discover-assets","enforcing-resource-attribution","federate-lakehouse-catalog","gcp-composer-troubleshooting","gcp-data-pipelines","gcp-dataflow","gcp-managed-airflow-dag-authoring","gcp-managed-airflow-migrations","gcp-managed-airflow-recommendations","gcp-managed-spark-upgrades","gcp-pipeline-orchestration","gcp-pipeline-resource-provisioning","gcp-spark","gcp-spark-observability","gcp-spark-troubleshooting","gcs-security-assessment","google-cloud-storage-basics","google-cloud-storage-bucket-architect","ml-best-practices","notebook-guidance","resolving-mcp-region-configs","schema-mapping"]],
  ["google-cloud-developer","Cloud","text-[#4285f4]",["google-cloud-developer","finding-google-skills","gcloud","google-cloud-recipe-auth","google-cloud-recipe-onboarding"]],
  ["google-health-developer","Activity","text-[#34a853]",["google-health-developer"]],
  ["google-home-developer","Blocks","text-[#4285f4]",["google-home-developer","google-home"]],
  ["elephant-goldfish-model","BookOpen","text-[#4285f4]",["elephant-goldfish-model","egm-brainstorm","egm-draft","egm-review","egm-review-loop"]],
  ["canva","Palette","text-[#7d2ae8]",["canva","canva-agent-guide","canva-autofill","canva-brand-check","canva-bulk-create","canva-cli","canva-create-flyer","canva-design-feedback","canva-edit-design","canva-implement-feedback","canva-instagram-post","canva-product-ad","canva-resize-for-social-media","canva-social-media-campaign","canva-template-autofill-setup","canva-thumbnail-maker"]],
  ["figma","PenTool","text-[#f24e1e]",["figma","figma-3d-transforms","figma-code-connect","figma-code-workflows","figma-create-new-file","figma-design-to-code","figma-generate-design","figma-generate-diagram","figma-generate-library","figma-generative-plugins","figma-implement-motion","figma-shaders","figma-spec","figma-swiftui","figma-use","figma-use-figjam","figma-use-motion","figma-use-slides","figma-weave-workflows"]],
  ["invideo","Video","text-[#ffd84d]",["invideo","higgsfield-to-invideo","hyperframes-to-invideo","invideo-generate","invideo-media","invideo-pipeline","invideo-timeline","magnific-to-invideo","openedit-to-invideo","remotion-to-invideo","runway-to-invideo"]],
  ["kling-ai","Image","text-foreground",["kling-ai","kling-ai-generate-image","kling-ai-generate-video"]],
  ["mobbin","LayoutGrid","text-foreground",["mobbin","best-practices","plain-writing","redesign-screen","search"]],
  ["science-overview","Atom","text-foreground",["science-overview"]],
  ["scientific-literature","BookOpen","text-[#eab308]",["scientific-literature","citation-check-viewer","citation-checker","clinical-trials-database","credentials","curated-dataset-viewer","dataset-curator","literature-search-arxiv","literature-search-biorxiv","literature-search-europepmc","literature-search-openalex","map-ncbi-taxonomy","map-uberon","openfda-database","paper-finder","paper-processing","predictingthepast","pubmed-database","uv","workflow-skill-creator"]],
  ["structural-biology","Dna","text-[#a855f7]",["structural-biology","alphafold-database-fetch-and-analyze","alphafold-kinome","biomolecular-structure-viewer","foldseek-structural-search","human-protein-atlas-database","interpro-database","ncbi-sequence-fetch","pdb-database","protein-sequence-msa","protein-sequence-similarity-search","pymol","reactome-database","string-database","uniprot-database"]],
  ["genomics","Microscope","text-[#4ade80]",["genomics","alphagenome-atlas-website-links","alphagenome-single-variant-analysis","alphagenome-variant-impact-score","clinvar-database","dbsnp-database","embl-ebi-ols","encode-ccres-database","ensembl-database","gnomad-database","gtex-database","jaspar-database","opentargets-database","quickgo-database","ucsc-conservation-and-tfbs","unibind-database"]],
  ["chemistry","FlaskConical","text-[#60a5fa]",["chemistry","chembl-database","cheminformatics-cofolding","cheminformatics-core","cheminformatics-doc2mol","cheminformatics-ml","cheminformatics-physics","cheminformatics-reactions","pubchem-database","rdkit-general"]],
  ["mass-spectrometry","TestTubes","text-[#f87171]",["mass-spectrometry","adduct-mass","gnps-spectral-search","magma","metfrag","mona-spectral-search","neutral-loss-lookup","rdkit-smiles-validation","sirius","spectral-coverage","spectrum-preprocessing"]],
  ["any-do","CheckSquare","text-[#0088ff]",["any-do","anydo"]],
  ["atlassian-teamwork","Workflow","text-[#2684ff]",["atlassian-teamwork","atlassian-twg-cli","jira-triage","confluence-brief"]],
  ["clickup","CheckSquare","text-[#7b68ee]",["clickup"]],
  ["docusign","FileSignature","text-[#4c00ff]",["docusign","docusign-auth","docusign-envelopes"]],
  ["dropbox","Package","text-[#0061ff]",["dropbox"]],
  ["granola","NotebookText","text-[#a3e635]",["granola"]],
  ["linear","CircleDot","text-[#5e6ad2]",["linear"]],
  ["monday-com","LayoutGrid","text-[#ff3d57]",["monday-com","monday"]],
  ["notion","NotebookText","text-foreground",["notion","notion-spec","notion-meeting-prep"]],
  ["pandadoc","FileSignature","text-[#248567]",["pandadoc"]],
  ["trello","LayoutGrid","text-[#0052cc]",["trello"]],
  ["cloudflare","Cloud","text-[#f38020]",["cloudflare","cloudflare-workers","cloudflare-observability"]],
  ["netlify","Globe","text-[#00c7b7]",["netlify","netlify-deploy"]],
  ["railway","TrainFront","text-foreground",["railway"]],
  ["spacefast","Rocket","text-[#22c55e]",["spacefast","build-website","edit-space","share-space","custom-domain","fix-deployment","apply-design-system","import-design-system","update-design","verify-design-system","setup","show-and-tell","moderate-show-and-tell"]],
  ["vercel","Triangle","text-foreground",["vercel","nextjs-app-router","vercel-ai-sdk"]],
  ["wix","LayoutTemplate","text-foreground",["wix","wix-headless"]],
  ["wordpress","Globe","text-[#3858e9]",["wordpress"]],
  ["arize-ax","Activity","text-[#a855f7]",["arize-ax","arize-evals"]],
  ["auth0","ShieldCheck","text-foreground",["auth0","auth0-migrate"]],
  ["base44","Blocks","text-[#f97316]",["base44"]],
  ["better-stack","Bell","text-foreground",["better-stack"]],
  ["browserbase","AppWindow","text-[#f93a23]",["browserbase"]],
  ["clerk","Fingerprint","text-[#6c47ff]",["clerk","clerk-webhooks"]],
  ["coderabbit","ShieldCheck","text-[#ff570a]",["coderabbit"]],
  ["context7","BookOpen","text-[#22c55e]",["context7"]],
  ["crowdstrike-falcon","ShieldCheck","text-[#e01e37]",["crowdstrike-falcon","crowdstrike"]],
  ["datadog","Activity","text-[#632ca6]",["datadog"]],
  ["dynatrace","Activity","text-[#1496ff]",["dynatrace"]],
  ["endor-labs-agent-kit","ShieldCheck","text-[#22c55e]",["endor-labs-agent-kit","endor-sca-remediate","endor-sast-triage"]],
  ["exabeam-agentic-soc","ShieldCheck","text-[#22c55e]",["exabeam-agentic-soc","soc"]],
  ["expo","Smartphone","text-foreground",["expo","eas-build"]],
  ["grafana-cloud","Activity","text-[#f46800]",["grafana-cloud","grafana-cloud-mcp"]],
  ["harness","Workflow","text-[#00ade4]",["harness"]],
  ["incident-io","Bell","text-[#f25533]",["incident-io"]],
  ["keenable","Search","text-[#2563eb]",["keenable"]],
  ["keenable-select","Search","text-[#2563eb]",["keenable-select"]],
  ["leapwork-play","Play","text-[#06b6d4]",["leapwork-play"]],
  ["mongodb-atlas","Database","text-[#00ed64]",["mongodb-atlas"]],
  ["neo4j","Database","text-[#018bff]",["neo4j","neo4j-cypher"]],
  ["parallel","Globe","text-foreground",["parallel"]],
  ["pingone","ShieldCheck","text-[#b3282d]",["pingone","ping-identity-pingone"]],
  ["postman","Send","text-[#ff6c37]",["postman","postman-tests"]],
  ["qodo","Code2","text-[#7952f5]",["qodo"]],
  ["scandit-sdk","ScanLine","text-foreground",["scandit-sdk"]],
  ["sentinelone-purple-ai","ShieldCheck","text-[#6b21a8]",["sentinelone-purple-ai","sentinelone-purple-mcp"]],
  ["sentry","Bug","text-[#7553ff]",["sentry","sentry-setup"]],
  ["sonarqube","ShieldCheck","text-[#4e9bcd]",["sonarqube"]],
  ["supabase","Database","text-[#3ecf8e]",["supabase","supabase-postgres"]],
  ["tavily","Search","text-[#3b82f6]",["tavily"]],
  ["testmu-ai","FlaskConical","text-[#0ea5e9]",["testmu-ai"]],
  ["bigin","Filter","text-[#1fae5a]",["bigin","zoho-bigin"]],
  ["databricks","Database","text-[#ff3621]",["databricks","databricks-dabs","databricks-lakeflow"]],
  ["intercom","MessageCircle","text-foreground",["intercom"]],
  ["levels-fyi","TrendingUp","text-[#64748b]",["levels-fyi"]],
  ["semrush","Search","text-[#ff642d]",["semrush"]],
  ["stripe","CreditCard","text-[#635bff]",["stripe"]],
  ["wispr-flow","Mic","text-foreground",["wispr-flow"]],
  ["zapier","Zap","text-[#ff4f00]",["zapier"]],
  ["zoho-books","Scale","text-[#2563eb]",["zoho-books","zohobooks-antigravity"]],
  ["zoho-crm","CircleUser","text-[#0ea5e9]",["zoho-crm","zoho-crm-plugin"]],
  ["zoho-desk","MessageCircle","text-[#22c55e]",["zoho-desk","zoho-desk-antigravity"]],
  ["zoho-projects","CheckSquare","text-[#ef4444]",["zoho-projects"]],
  ["cad-and-simulation","Boxes","text-[#38bdf8]",["cad-and-simulation","cad","cad-parametric","fea-simulation","pcb-design","cad-viewer"]],
  ["looker","LineChart","text-[#4285f4]",["looker"]],
  ["harvey","Scale","text-foreground",["harvey"]],
  ["n8n","Workflow","text-[#ea4b71]",["n8n","n8n-skills","n8n-expressions"]],
  ["adspirer-marketing-analytics","BarChart3","text-foreground",["adspirer-marketing-analytics","adspirer-analytics"]],
  ["aiven","Database","text-[#ff3554]",["aiven"]],
  ["bird","Send","text-foreground",["bird"]],
  ["boardwise","ClipboardList","text-foreground",["boardwise"]],
  ["cobrief","Search","text-[#9ca3af]",["cobrief"]],
  ["cortex-appsec","ShieldCheck","text-[#22c55e]",["cortex-appsec"]],
  ["courtlistener","Scale","text-[#b91c1c]",["courtlistener","courtlistener-research","courtlistener-citations","courtlistener-dockets"]],
  ["courtroom5","Scale","text-[#ef4444]",["courtroom5"]],
  ["descrybe-legal-engine","Scale","text-[#e11d48]",["descrybe-legal-engine"]],
  ["directcase-legal-search","Scale","text-[#2563eb]",["directcase-legal-search"]],
  ["firecrawl","Flame","text-[#ff6b35]",["firecrawl"]],
  ["coreweave-forge-agent-lens","Activity","text-[#2563eb]",["coreweave-forge-agent-lens","forge-agent-lens"]],
  ["ideals","FolderOpen","text-[#10b981]",["ideals"]],
  ["lawve","Scale","text-[#ef4444]",["lawve"]],
  ["legal-data-hunter","Scale","text-[#0ea5e9]",["legal-data-hunter"]],
  ["legalquants","BookOpen","text-[#6366f1]",["legalquants"]],
  ["midpage-legal-research","Scale","text-[#2563eb]",["midpage-legal-research","midpage"]],
  ["orca-security","ShieldCheck","text-[#06b6d4]",["orca-security"]],
];

const PLUGIN_META_BY_COMMAND: ReadonlyMap<string, PluginCommandMeta> = (() => {
  const map = new Map<string, PluginCommandMeta>();
  for (const [name, icon, tint, commands] of PLUGIN_COMMAND_TUPLES) {
    const meta: PluginCommandMeta = { name, icon, tint };
    for (const command of commands) {
      if (!map.has(command)) map.set(command, meta);
    }
  }
  return map;
})();

/** All known catalog plugin slash command names (lowercased, without leading `/`). */
export const ALL_PLUGIN_COMMAND_NAMES: ReadonlySet<string> = new Set(PLUGIN_META_BY_COMMAND.keys());

/** Look up the lightweight plugin identity associated with a slash command name. */
export function findPluginCommandMeta(commandName: string): PluginCommandMeta | null {
  const clean = commandName.trim().replace(/^\//, "").toLowerCase();
  if (!clean) return null;
  return PLUGIN_META_BY_COMMAND.get(clean) ?? null;
}
