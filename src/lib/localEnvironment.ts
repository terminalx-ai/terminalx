import { basename, trimTrailingSeparators } from "@/lib/paths";
import { invoke } from "./api";
import reserved from "../../src-tauri/src/store/environment_reserved.json";

/**
 * One variable of a scope. `user` and `repository` rows are TerminalX's own
 * (Keychain, or stored plainly by choice); the others are names the repository
 * files or managed policy set, listed as Layered configuration lists them,
 * never with their values.
 */
export type EnvironmentSource = "user" | "repository" | "repositoryShared" | "repositoryLocal" | "managed";
export interface EnvironmentRow {
  name: string;
  scope: EnvironmentSource;
  overridden: boolean;
  /** In the Keychain. Absent from older runtimes: treated as true. */
  secret?: boolean;
  /** Only for a value the user chose to store plainly. */
  value?: string;
  /** Personal rows: Git common directories of repositories that override it. */
  overriddenIn?: string[];
}
/** `secret: false` stores the value plainly; omitted keeps it in the Keychain. */
export interface EnvironmentInput { name: string; value: string; secret?: boolean }

/** Where a proxied secret's real value is kept (never stored plainly in JSON). */
export type ProxiedSecretSource =
  | { kind: "keychain"; keyId: string }
  | { kind: "onePassword"; opUri: string };

/** Metadata for a host-scoped secret injected only onto allowlisted outbound requests. */
export interface ProxiedSecretRule {
  id: string;
  envName: string;
  source: ProxiedSecretSource;
  hosts: string[];
  headerName: string;
  headerPrefix: string;
  valuePrefixes?: string[];
  projects?: string[];
}

export type ProxiedSecretSourceInput =
  | { kind: "keychain"; secretValue?: string }
  | { kind: "onePassword"; opUri: string };

export interface ProxiedSecretInput {
  id?: string;
  envName: string;
  source: ProxiedSecretSourceInput;
  hosts: string[];
  headerName?: string;
  headerPrefix?: string;
  valuePrefixes?: string[];
  projects?: string[];
}

export const secretProxy = {
  list: () => invoke<ProxiedSecretRule[]>("secret_proxy_list"),
  save: (input: ProxiedSecretInput) => invoke<ProxiedSecretRule>("secret_proxy_save", { input }),
  delete: (id: string) => invoke<boolean>("secret_proxy_delete", { id }),
};

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** Validates one exact allowlisted hostname (no wildcards, IPs, localhost, schemes, ports, or paths). */
export function validateProxyHost(raw: string): string | null {
  if (!raw || raw !== raw.trim()) return "Enter an exact host name without leading or trailing spaces.";
  if (raw.includes("*")) return "Wildcards are not allowed. Enter exact host names like api.stripe.com.";
  if (raw.includes("://") || raw.includes("/") || raw.includes("?") || raw.includes("#") || raw.includes("@") || raw.includes("\\")) {
    return "Enter only the host name (for example api.stripe.com), without a scheme, path, or credentials.";
  }
  if (raw.includes(":") || raw.includes("[") || raw.includes("]")) {
    return "Enter only the host name without a port or IPv6 address.";
  }
  const host = raw.toLowerCase();
  if (host.length > 253) return "Host name is too long.";
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".localdomain") || host === "ip6-localhost" || host === "ip6-loopback") {
    return "Localhost addresses cannot receive proxied secrets.";
  }
  if (IPV4_RE.test(host)) return "IP addresses are not allowed. Use an exact domain name.";
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) return "Enter a valid host name like api.stripe.com.";
  const labels = host.split(".");
  if (labels.length < 2) return "Enter a full domain name like api.stripe.com.";
  for (const label of labels) {
    if (!DNS_LABEL_RE.test(label)) return `Invalid host name "${raw}".`;
  }
  const tld = labels[labels.length - 1];
  if (/^\d+$/.test(tld)) return "IP addresses are not allowed. Use an exact domain name.";
  return null;
}

/** Parses comma- or newline-separated host names into a canonical lowercase deduplicated list. */
export function parseProxyHosts(text: string): { hosts: string[]; error: string | null } {
  const tokens = text.split(/[\n,]+/).map((item) => item.trim()).filter(Boolean);
  if (tokens.length === 0) return { hosts: [], error: "Add at least one allowed site." };
  const hosts: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const problem = validateProxyHost(token);
    if (problem) return { hosts: [], error: problem };
    const canonical = token.toLowerCase();
    if (!seen.has(canonical)) {
      seen.add(canonical);
      hosts.push(canonical);
    }
  }
  return { hosts, error: null };
}

/** Validates a 1Password secret reference (`op://<vault>/<item>[/<section>]/<field>`). */
export function validateOpSecretUri(uri: string): string | null {
  if (!uri) return "Enter a 1Password reference like op://Engineering/Stripe/api_key.";
  if (uri !== uri.trim()) return "1Password reference cannot have leading or trailing spaces.";
  if (!uri.startsWith("op://")) return "1Password reference must start with op://.";
  const rest = uri.slice("op://".length);
  if (!rest || /[?#\\]/.test(rest) || /[\x00-\x1f\x7f]/.test(rest)) {
    return "1Password reference contains unsupported characters.";
  }
  const segments = rest.split("/");
  if (segments.length !== 3 && segments.length !== 4) {
    return "Use op://<vault>/<item>/<field> or op://<vault>/<item>/<section>/<field>.";
  }
  for (const seg of segments) {
    if (!seg || seg !== seg.trim() || seg === "." || seg === ".." || seg.length > 128) {
      return "Each part of the 1Password reference must be a valid vault, item, or field name.";
    }
  }
  return null;
}

/** Formats the subtitle line under a proxied secret row, e.g. "Sent only to api.stripe.com · storefront". */
export function formatProxiedSecretSubtitle(
  rule: Pick<ProxiedSecretRule, "hosts" | "projects">,
  projects: { name: string; path: string }[] = [],
): string {
  const sites = rule.hosts.join(", ");
  const scopePaths = rule.projects ?? [];
  if (scopePaths.length === 0) return `Sent only to ${sites} · All projects`;
  const names = scopePaths.map((path) => {
    const clean = trimTrailingSeparators(path);
    return projects.find((p) => trimTrailingSeparators(p.path) === clean)?.name ?? basename(clean);
  });
  return `Sent only to ${sites} · ${names.join(", ")}`;
}

export const environment = {
  list: (projectPath: string | null) => invoke<EnvironmentRow[]>("environment_list", { projectPath }),
  reveal: (projectPath: string | null, name: string) => invoke<string>("environment_reveal", { projectPath, name }),
  copy: (projectPath: string | null, name: string) => invoke<void>("environment_copy", { projectPath, name }),
  save: (projectPath: string | null, inputs: EnvironmentInput[], previous: string | null = null) => invoke<boolean>("environment_save", { projectPath, inputs, previous }),
  delete: (projectPath: string | null, name: string) => invoke<boolean>("environment_delete", { projectPath, name }),
  readFile: (projectPath: string, path: string) => invoke<string>("environment_read_file", { projectPath, path }),
  changed: (id: string) => invoke<{ changed: boolean; unavailable: boolean }>("environment_changed", { id }),
};

const RESERVED = new Set(reserved.names);
export function environmentNameError(name: string): string | null {
  if (name.length > 128 || !/^[A-Z_][A-Z0-9_]*$/.test(name)) return "Use a name matching [A-Z_][A-Z0-9_]* (at most 128 characters).";
  if (RESERVED.has(name) || reserved.prefixes.some((prefix) => name.startsWith(prefix))) return "This name is reserved by TerminalX.";
  return null;
}

/** Why a name can't be used, in a few words for a list ("starts with a digit"); null when it can. */
export function environmentNameProblem(name: string): string | null {
  if (!name) return "no name before =";
  if (name.length > 128) return "name over 128 characters";
  if (/^[0-9]/.test(name)) return "starts with a digit";
  if (/^[A-Za-z0-9_]+$/.test(name) && /[a-z]/.test(name)) return "has lowercase letters";
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) return "only A-Z, 0-9 and _ allowed";
  if (RESERVED.has(name) || reserved.prefixes.some((prefix) => name.startsWith(prefix))) return "reserved by TerminalX";
  return null;
}

/**
 * The name of a skipped line as the sheet may show it: only one that reads as
 * an identifier, in one case (BAD_NAME, 2FA_SEED, lower_case). A mixed-case
 * run such as a padded base64 token's body ("dGVzdA==" splits at the first
 * "=") may be a secret, so it is not shown.
 */
const shownName = (name: string) => name.length <= 64 && (/^[A-Z0-9_]+$/.test(name) || /^[a-z_][a-z0-9_]*$/.test(name)) ? name : "";

/** A pasted line that is not imported: its 1-based line number, the name (never the value) and why. */
export interface SkippedLine { line: number; name: string; reason: string }

/** Literal dotenv assignments only: no interpolation, commands or multiline values. */
export function parseLocalEnv(text: string, existing: string[] = []) {
  const inputs: EnvironmentInput[] = [];
  const skipped: SkippedLine[] = [];
  /** The line each of `inputs` came from. */
  const lines: number[] = [];
  const known = new Set(existing);
  const names = new Set<string>();
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const assignment = line.replace(/^export\s+/, "");
    const split = assignment.indexOf("=");
    // Without "=" the line may be a bare secret, so not even a name is shown.
    const name = split < 0 ? "" : assignment.slice(0, split).trim();
    let value = split < 0 ? "" : assignment.slice(split + 1).trim();
    let reason = split < 0 ? "no = sign" : environmentNameProblem(name);
    if (!reason && known.has(name)) reason = "already set here";
    if (!reason && names.has(name)) reason = "listed twice";
    if (!reason && (value.startsWith('"') || value.startsWith("'"))) {
      const quote = value[0];
      const end = value.indexOf(quote, 1);
      if (end < 0 || (value.slice(end + 1).trim() && !value.slice(end + 1).trim().startsWith("#"))) reason = "unmatched quotes";
      else value = value.slice(1, end);
    } else if (!reason) {
      value = value.replace(/\s+#.*$/, "").trimEnd();
    }
    if (!reason && (value.includes("\0") || new TextEncoder().encode(value).length > 64 * 1024)) reason = "value has a NUL or is over 64 KiB";
    if (reason) skipped.push({ line: i + 1, name: shownName(name), reason });
    else { inputs.push({ name, value }); lines.push(i + 1); names.add(name); }
  }
  return { inputs, skipped, lines };
}

export const isPrivateRow = (row: EnvironmentRow) => row.scope === "user" || row.scope === "repository";
export const isSecretRow = (row: EnvironmentRow) => row.secret !== false;

const SECRET_WORDS = new Set(["KEY", "KEYS", "APIKEY", "TOKEN", "TOKENS", "SECRET", "SECRETS", "PASSWORD", "PASSWD", "PASS", "PWD", "PASSPHRASE", "CREDENTIAL", "CREDENTIALS", "AUTH", "PRIVATE", "SEED", "COOKIE", "SALT", "SIGNATURE", "DSN", "CERT"]);
const SECRET_PREFIXES = /^(sk[-_]|rk_|pk_live_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|glpat-|xox[abposr]-|AKIA|ASIA|AIza|ya29\.|sntry[su]_|npm_|phc_|shpat_|SG\.|eyJ)/;

/** Whether a value itself looks like a credential (key prefix, PEM block, URL with password, or high-entropy token). */
export function looksSensitiveValue(value: string): boolean {
  const text = value.trim();
  if (!text) return false;
  if (SECRET_PREFIXES.test(text) || text.includes("-----BEGIN") || /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/i.test(text)) return true;
  return randomLooking(text);
}

/**
 * Whether a value should go to the Keychain. Deliberately generous: a value
 * stored there by mistake costs a Reveal click, one stored plainly by mistake
 * sits in a settings file. Names with a secret word (API_KEY, GH_TOKEN,
 * DB_PASSWORD, SENTRY_DSN, …), known credential shapes (sk-…, ghp_…, AKIA…,
 * JWTs, PEM keys, URLs with a password) and long random strings count.
 */
export function looksSecret(name: string, value: string): boolean {
  const words = name.split("_").filter(Boolean);
  if (words.some((word) => SECRET_WORDS.has(word)) || /(TOKEN|SECRET|PASSWORD|APIKEY)$/.test(name)) return true;
  return looksSensitiveValue(value);
}

function randomLooking(text: string): boolean {
  // Paths, URLs and command-line flags are not random, however long.
  if (text.length < 24 || /\s/.test(text) || /^[-/~.]/.test(text) || text.includes("://") || !/^[A-Za-z0-9+/=_.-]+$/.test(text)) return false;
  if (!/[0-9]/.test(text) || !/[A-Z]/.test(text) || !/[a-z]/.test(text)) return false;
  const counts = new Map<string, number>();
  for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);
  let entropy = 0;
  for (const n of counts.values()) entropy -= (n / text.length) * Math.log2(n / text.length);
  return entropy >= 3.5;
}

/** Where an input goes: the Keychain switch on keeps secret-looking values there. */
export const withStorage = (inputs: EnvironmentInput[], keepSecrets: boolean): EnvironmentInput[] =>
  inputs.map(({ name, value }) => ({ name, value, secret: keepSecrets && looksSecret(name, value) }));

export const REPOSITORY_FILES: Partial<Record<EnvironmentSource, string>> = {
  repositoryShared: ".terminalx/settings.json",
  repositoryLocal: ".terminalx/settings.local.json",
  managed: "Managed policy",
};

/** The project a repository's Git common directory belongs to, for a label. */
export function repositoryName(commonDir: string, projects: { name: string; path: string }[]): string {
  const root = commonDir.replace(/[\\/]\.git[\\/]?$/, "");
  return projects.find((p) => trimTrailingSeparators(p.path) === root)?.name ?? basename(root);
}

/**
 * The "Applies to" column: where the value comes from and what it overrides.
 * On the Personal page a row applies to all projects unless a project
 * overrides it; on a project page it is from Personal, overrides Personal,
 * this project's own, or a repository file.
 */
export function appliesTo(row: EnvironmentRow, rows: EnvironmentRow[], page: "personal" | "repository", projects: { name: string; path: string }[] = []): string {
  if (page === "personal") {
    if (row.scope === "managed") return "Managed policy";
    return row.overriddenIn?.length ? `overridden in ${row.overriddenIn.map((dir) => repositoryName(dir, projects)).join(", ")}` : "All projects";
  }
  if (row.scope === "user") return "from Personal";
  const overridesPersonal = rows.some((other) => other.scope === "user" && other.name === row.name);
  const source = row.scope === "repository" ? "This project" : REPOSITORY_FILES[row.scope] ?? row.scope;
  return overridesPersonal ? (row.scope === "repository" ? "overrides Personal" : `${source} · overrides Personal`) : source;
}

/** What TerminalX itself sets in every agent and terminal it starts. */
export const TERMINALX_VARIABLES: { names: string; description: string; reserved?: boolean }[] = [
  { names: "TERM, COLORTERM, TERM_PROGRAM", description: "Terminal capabilities and application name" },
  { names: "PATH", description: "Login shell executable search path" },
  { names: "RACCOON", description: "TerminalX terminal marker" },
  { names: "RACCOON_SESSION_ID, RACCOON_TAB_ID", description: "Agent session and tab identity" },
  { names: "TERMINALX_PORT", description: "First port of this workspace's block of 10, the same each launch" },
  { names: "TERMINALX_PORTS", description: "All 10 ports of the workspace's block, comma-separated" },
  { names: "TERMINALX_NEXT_SOCKET", description: "Local control socket" },
  { names: "RACCOON_HOOK_SOCKET", description: "Agent hook socket" },
  { names: "TERMINALX_NEXT_TOKEN, RACCOON_HOOK_TOKEN", description: "Private control and hook credentials" },
  { names: "CODEX_HOME", description: "Codex launch configuration directory" },
  { names: "GITHUB_TOKEN", description: "GitHub access managed automatically by TerminalX", reserved: false },
];

/** Variables the agents read, shown on a project page with whether each is set. */
export const AGENT_VARIABLES: { name: string; description: string }[] = [
  { name: "ANTHROPIC_API_KEY", description: "Lets Claude Code use an API key instead of your Claude login." },
  { name: "ANTHROPIC_BASE_URL", description: "Points Claude Code at another Anthropic-compatible endpoint." },
  { name: "CLAUDE_CODE_USE_BEDROCK", description: "Sends Claude Code requests to Amazon Bedrock." },
  { name: "AWS_REGION", description: "Region for Bedrock requests." },
  { name: "AWS_PROFILE", description: "Named AWS profile for Bedrock credentials." },
  { name: "CLAUDE_CODE_USE_VERTEX", description: "Sends Claude Code requests to Google Vertex AI." },
  { name: "ANTHROPIC_VERTEX_PROJECT_ID", description: "Google Cloud project for Vertex requests." },
  { name: "CLOUD_ML_REGION", description: "Region for Vertex requests." },
  { name: "OPENAI_API_KEY", description: "Lets Codex use an API key instead of ChatGPT sign-in." },
  { name: "OPENAI_BASE_URL", description: "Points Codex at another OpenAI-compatible endpoint." },
  { name: "HTTPS_PROXY", description: "Proxy for the agents' outgoing requests." },
  { name: "NODE_EXTRA_CA_CERTS", description: "Extra certificate authorities for Node-based agents." },
];

export interface DocumentedVariable { name: string; description: string | null; status: string; set: boolean }

/**
 * The project page's documented variables: those the agents read, then the
 * names the repository files declare, each with where it is set (or not).
 */
export function documentedVariables(rows: EnvironmentRow[]): DocumentedVariable[] {
  const status = (name: string) => {
    const set = rows.filter((row) => row.name === name);
    const own = set.find((row) => row.scope !== "user" && !row.overridden) ?? set.find((row) => row.scope !== "user");
    if (own) return { set: true, status: own.scope === "repository" ? "Set in this project" : `Set in ${REPOSITORY_FILES[own.scope]}` };
    return set.length ? { set: true, status: "Set in Personal" } : { set: false, status: "Not set" };
  };
  const files = [...new Set(rows.filter((row) => row.scope === "repositoryShared" || row.scope === "repositoryLocal").map((row) => row.name))]
    .filter((name) => !AGENT_VARIABLES.some((v) => v.name === name)).sort();
  return [
    ...AGENT_VARIABLES.map(({ name, description }) => ({ name, description, ...status(name) })),
    ...files.map((name) => ({ name, description: null, ...status(name) })),
  ];
}
