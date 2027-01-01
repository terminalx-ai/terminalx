import { cn } from "@/lib/cn";

export interface McpServerBadgeInfo {
  /** Short 1-2 character monogram for the server badge. */
  letter: string;
  /** Canonical display label (used for titles/accessibility). */
  label: string;
  /** Tailwind tone classes using semantic palette tokens (no arbitrary text-[Npx]). */
  toneClass: string;
  /** True when matched from the curated common MCP server catalog. */
  known: boolean;
}

interface CatalogEntry {
  letter: string;
  label: string;
  toneClass: string;
}

/**
 * Curated icon/letter map for common MCP servers (PRO-229).
 * Keys match normalized lowercase server names and common prefixes.
 */
export const MCP_SERVER_ICONS: Readonly<Record<string, CatalogEntry>> = {
  terminalx: { letter: "TX", label: "TerminalX", toneClass: "bg-accent/15 text-accent border-accent/30" },
  github: { letter: "GH", label: "GitHub", toneClass: "bg-foreground/10 text-foreground border-hairline-strong" },
  linear: { letter: "LN", label: "Linear", toneClass: "bg-thinking/15 text-thinking border-thinking/30" },
  sentry: { letter: "SN", label: "Sentry", toneClass: "bg-destructive/15 text-destructive border-destructive/30" },
  postgres: { letter: "PG", label: "Postgres", toneClass: "bg-info/15 text-info border-info/30" },
  postgresql: { letter: "PG", label: "Postgres", toneClass: "bg-info/15 text-info border-info/30" },
  supabase: { letter: "SB", label: "Supabase", toneClass: "bg-add/15 text-add border-add/30" },
  slack: { letter: "SL", label: "Slack", toneClass: "bg-merged/15 text-merged border-merged/30" },
  notion: { letter: "NT", label: "Notion", toneClass: "bg-foreground/10 text-foreground border-hairline-strong" },
  playwright: { letter: "PW", label: "Playwright", toneClass: "bg-add/15 text-add border-add/30" },
  puppeteer: { letter: "PP", label: "Puppeteer", toneClass: "bg-add/15 text-add border-add/30" },
  figma: { letter: "FG", label: "Figma", toneClass: "bg-merged/15 text-merged border-merged/30" },
  stripe: { letter: "ST", label: "Stripe", toneClass: "bg-thinking/15 text-thinking border-thinking/30" },
  vercel: { letter: "VC", label: "Vercel", toneClass: "bg-foreground/10 text-foreground border-hairline-strong" },
  cloudflare: { letter: "CF", label: "Cloudflare", toneClass: "bg-warning/15 text-warning border-warning/30" },
  jira: { letter: "JR", label: "Jira", toneClass: "bg-info/15 text-info border-info/30" },
  confluence: { letter: "CN", label: "Confluence", toneClass: "bg-info/15 text-info border-info/30" },
  filesystem: { letter: "FS", label: "Filesystem", toneClass: "bg-veil-strong text-muted-foreground border-hairline-strong" },
  memory: { letter: "MM", label: "Memory", toneClass: "bg-thinking/15 text-thinking border-thinking/30" },
  fetch: { letter: "FT", label: "Fetch", toneClass: "bg-info/15 text-info border-info/30" },
  sqlite: { letter: "SQ", label: "SQLite", toneClass: "bg-info/15 text-info border-info/30" },
  redis: { letter: "RD", label: "Redis", toneClass: "bg-destructive/15 text-destructive border-destructive/30" },
  datadog: { letter: "DD", label: "Datadog", toneClass: "bg-merged/15 text-merged border-merged/30" },
  aws: { letter: "AW", label: "AWS", toneClass: "bg-warning/15 text-warning border-warning/30" },
  gcp: { letter: "GC", label: "GCP", toneClass: "bg-info/15 text-info border-info/30" },
};

const FALLBACK_TONES = [
  "bg-info/15 text-info border-info/25",
  "bg-add/15 text-add border-add/25",
  "bg-merged/15 text-merged border-merged/25",
  "bg-warning/15 text-warning border-warning/25",
  "bg-thinking/15 text-thinking border-thinking/25",
] as const;

function fallbackLetter(name: string): string {
  const parts = name
    .trim()
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  }
  const clean = parts[0] ?? name.trim();
  return (clean.slice(0, 2) || "MC").toUpperCase();
}

function hashTone(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) {
    h = (h * 31 + name.charCodeAt(i)) >>> 0;
  }
  return FALLBACK_TONES[h % FALLBACK_TONES.length];
}

/** Resolve icon monogram and tone for an MCP server name. */
export function mcpServerBadgeInfo(name: string, builtIn = false): McpServerBadgeInfo {
  const raw = name.trim();
  const normalized = raw.toLowerCase();
  if (builtIn || normalized === "terminalx") {
    return { ...MCP_SERVER_ICONS.terminalx, known: true };
  }
  if (MCP_SERVER_ICONS[normalized]) {
    return { ...MCP_SERVER_ICONS[normalized], known: true };
  }
  for (const [key, entry] of Object.entries(MCP_SERVER_ICONS)) {
    if (normalized.startsWith(`${key}-`) || normalized.startsWith(`${key}_`) || normalized.endsWith(`-${key}`) || normalized.endsWith(`_${key}`)) {
      return { ...entry, known: true };
    }
  }
  return {
    letter: fallbackLetter(raw),
    label: raw || "MCP",
    toneClass: hashTone(normalized),
    known: false,
  };
}

/** Extract `{ server, tool }` from an MCP tool name (`mcp__github__list_prs`). */
export function parseMcpToolName(toolName: string): { server: string; tool: string } | null {
  if (!toolName.startsWith("mcp__")) return null;
  const parts = toolName.split("__").filter(Boolean);
  if (parts.length < 3) return null;
  return { server: parts[1], tool: parts.slice(2).join("__") };
}

/** Compact monogram badge identifying an MCP server in the popover and chat tool rows. */
export function McpServerBadge({
  name,
  builtIn = false,
  className,
}: {
  name: string;
  builtIn?: boolean;
  className?: string;
}) {
  const info = mcpServerBadgeInfo(name, builtIn);
  return (
    <span
      aria-hidden
      title={info.label}
      data-testid={`mcp-server-badge-${name.toLowerCase()}`}
      data-known={info.known ? "true" : "false"}
      className={cn(
        "tx-quiet inline-flex size-5 shrink-0 items-center justify-center rounded font-mono text-support font-semibold leading-none tracking-tight select-none",
        info.toneClass,
        className,
      )}
    >
      {info.letter}
    </span>
  );
}
